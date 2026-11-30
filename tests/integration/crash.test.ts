// Integration test 4 (DESIGN.md 10.2): crash and recovery. The server is a child process.
//
// Isolation rule: before inspecting a restarted server, every original provider is destroyed or
// disconnected, so no surviving client can resend lost updates and hide a persistence bug.
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { covers } from '../../shared/src/durable'
import { readDocFromDisk } from '../../server/src/persistence'
import {
  cleanup,
  createDocument,
  freshClient,
  logFiles,
  makeClient,
  rawConnect,
  startServer,
  tmpDataDir,
  waitFor,
  type Client
} from '../helpers'

afterEach(cleanup)

/** Appends a line and waits until that edit is acknowledged. */
async function ackedEdit(client: Client, line: string): Promise<void> {
  client.text.insert(client.text.length, line)
  await waitFor(() => client.tracker.isSaved(), 5000, `ack for ${JSON.stringify(line)}`)
}

const logPath = (dataDir: string, docId: string, name = 'log.0') => path.join(dataDir, 'docs', docId, name)

describe('4. crash and recovery', () => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    test(`(${signal === 'SIGTERM' ? 'a' : 'b'}) acked edits survive ${signal}`, async () => {
      const dataDir = tmpDataDir()
      let server = await startServer({ dataDir })
      const docId = await createDocument(server.port)
      const a = makeClient(server.port, docId)
      for (const line of ['one\n', 'two\n', 'three\n']) await ackedEdit(a, line)
      a.text.delete(0, 4)
      await waitFor(() => a.tracker.isSaved(), 5000, 'ack for the delete')
      const acked = a.tracker.lastAcked()!
      a.destroy()

      const exit = await server.kill(signal)
      if (signal === 'SIGTERM') expect(exit.code).toBe(0)
      expect(readDocFromDisk(dataDir, docId)).toBe('two\nthree\n')

      server = await startServer({ dataDir, port: server.port })
      const fresh = await freshClient(server.port, docId)
      expect(fresh.text.toString()).toBe('two\nthree\n')
      expect(covers(Y.snapshot(fresh.doc), acked)).toBe(true)
    })
  }

  test('(c) torn append: truncated on load, acked edits kept, the client resends the rest', async () => {
    const dataDir = tmpDataDir()
    let server = await startServer({ dataDir, env: { TEST_FAULT: 'torn-append-after:3' } })
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    for (const line of ['one\n', 'two\n', 'three\n']) await ackedEdit(a, line)
    const goodSize = fs.statSync(logPath(dataDir, docId)).size
    const acked = a.tracker.lastAcked()!

    a.text.insert(a.text.length, 'four\n') // the fourth append is torn
    const exit = await server.exited
    expect(exit.signal).toBe('SIGKILL')
    a.provider.disconnect()
    expect(a.tracker.isSaved()).toBe(false)
    expect(fs.statSync(logPath(dataDir, docId)).size).toBeGreaterThan(goodSize) // half a record

    server = await startServer({ dataDir, port: server.port })
    const witness = await freshClient(server.port, docId) // opening the room runs recovery
    expect(fs.statSync(logPath(dataDir, docId)).size).toBe(goodSize)
    expect(witness.text.toString()).toBe('one\ntwo\nthree\n')
    expect(covers(Y.snapshot(witness.doc), acked)).toBe(true) // I3
    witness.destroy()

    a.provider.connect()
    await waitFor(() => a.tracker.isSaved(), 5000, 'A to resend and be acked')
    const fresh = await freshClient(server.port, docId)
    expect(fresh.text.toString()).toBe('one\ntwo\nthree\nfour\n')
    expect(readDocFromDisk(dataDir, docId)).toBe('one\ntwo\nthree\nfour\n')
  })

  for (const stage of ['before-rename', 'after-rename'] as const) {
    test(`(d) crash mid-compaction, ${stage}`, async () => {
      const dataDir = tmpDataDir()
      const env = { COMPACT_THRESHOLD: '5' }
      let server = await startServer({ dataDir, env: { ...env, TEST_FAULT: `crash-in-compaction:${stage}` } })
      const docId = await createDocument(server.port)

      const a = makeClient(server.port, docId)
      for (const line of ['1\n', '2\n', '3\n']) await ackedEdit(a, line)
      const acked = a.tracker.lastAcked()!
      a.destroy()

      // Another client pushes the record counter past the threshold; the server dies in compaction.
      const b = makeClient(server.port, docId)
      await waitFor(() => b.provider.synced, 5000, 'B sync')
      let exited = false
      server.exited.then(() => (exited = true))
      for (let i = 4; !exited && i < 20; i++) {
        b.text.insert(b.text.length, `${i}\n`)
        await waitFor(() => exited || b.tracker.isSaved(), 5000, 'ack or crash')
      }
      expect((await server.exited).signal).toBe('SIGKILL')
      b.destroy()
      expect(logFiles(dataDir, docId)).toEqual(stage === 'before-rename' ? ['log.0', 'log.1.tmp'] : ['log.0', 'log.1'])

      server = await startServer({ dataDir, port: server.port, env })
      const witness = await freshClient(server.port, docId)
      expect(covers(Y.snapshot(witness.doc), acked)).toBe(true) // I3
      expect(witness.text.toString()).toBe('1\n2\n3\n4\n5\n6\n') // the sixth append was synced before compaction began
      const current = stage === 'before-rename' ? 'log.0' : 'log.1'
      expect(logFiles(dataDir, docId)).toEqual([current]) // exactly one log after load

      // A later compaction succeeds.
      for (const line of ['a\n', 'b\n', 'c\n', 'd\n', 'e\n', 'f\n']) await ackedEdit(witness, line)
      const after = logFiles(dataDir, docId)
      expect(after).toHaveLength(1)
      expect(Number(after[0].slice(4))).toBeGreaterThan(Number(current.slice(4)))
      expect(readDocFromDisk(dataDir, docId)).toBe('1\n2\n3\n4\n5\n6\na\nb\nc\nd\ne\nf\n')
    })
  }

  test('(e) append failure is fail-stop: exit 1, FATAL line, no ack; the client resends after restart', async () => {
    const dataDir = tmpDataDir()
    let server = await startServer({ dataDir, env: { TEST_FAULT: 'append-fail-after:3' } })
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    for (const line of ['one\n', 'two\n', 'three\n']) await ackedEdit(a, line)

    a.text.insert(a.text.length, 'four\n') // the fourth append throws
    const exit = await server.exited
    expect(exit.code).toBe(1)
    expect(server.stderr()).toContain(`FATAL persistence: append failed doc=${docId}`)
    await waitFor(() => !a.provider.wsconnected, 5000, 'A to go offline')
    expect(a.tracker.isSaved()).toBe(false) // never acked
    expect(readDocFromDisk(dataDir, docId)).toBe('one\ntwo\nthree\n')

    server = await startServer({ dataDir, port: server.port })
    await waitFor(() => a.tracker.isSaved(), 10_000, 'A to reconnect, resend, and be acked')
    const b = await freshClient(server.port, docId)
    expect(b.text.toString()).toBe('one\ntwo\nthree\nfour\n')
  })

  test('(f) crash window: an unacked edit is recovered from the surviving client', async () => {
    const dataDir = tmpDataDir()
    let server = await startServer({ dataDir })
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    await ackedEdit(a, 'acked\n')

    a.text.insert(a.text.length, 'in flight\n')
    await server.kill('SIGKILL') // no ack wait; A stays alive

    server = await startServer({ dataDir, port: server.port })
    await waitFor(() => a.tracker.isSaved(), 10_000, 'A to reconnect, resend, and be acked')
    expect(readDocFromDisk(dataDir, docId)).toBe('acked\nin flight\n')
  })

  test('(g) corruption: the room is refused, the error is logged, the file is untouched', async () => {
    const dataDir = tmpDataDir()
    let server = await startServer({ dataDir })
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    for (const line of ['one\n', 'two\n', 'three\n']) await ackedEdit(a, line)
    a.destroy()
    await server.kill('SIGTERM')

    const file = logPath(dataDir, docId)
    const image = fs.readFileSync(file)
    image[9] ^= 0xff // inside the first (non-final) record's payload
    fs.writeFileSync(file, image)

    server = await startServer({ dataDir, port: server.port })
    const attempt = await rawConnect(`ws://localhost:${server.port}/ws/${docId}`)
    expect(attempt.closeCode).toBe(1011)
    await waitFor(() => server.stderr().includes(`ERROR persistence: cannot open doc=${docId}`), 5000, 'error log')
    expect(server.stderr()).toContain(`ERROR persistence: corrupt record doc=${docId} offset=0`)
    expect(fs.readFileSync(file)).toEqual(image)

    // The server keeps serving other documents.
    const other = await createDocument(server.port)
    const b = makeClient(server.port, other)
    await ackedEdit(b, 'still serving\n')
  })
})
