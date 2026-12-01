// Power-loss tests (DESIGN.md 6.6, 10.2 item 7). DATA_DIR is a LazyFS mount, and a "power cut" is
// SIGKILL followed by lazyfs::clear-cache, which drops every byte the server wrote but did not sync.
//
// The crash tests in tests/integration only kill the process. The OS keeps its page cache, so they
// pass even if fdatasync is never called. These tests do not: if an ack were sent before the
// record was synced, clear-cache would drop the record and the acked edit would be gone.
//
// Isolation rule as in crash.test.ts: every original client is destroyed before the restarted
// server is inspected, so no client can resend what the server lost.
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { covers } from '../../shared/src/durable'
import { cleanup, createDocument, freshClient, logFiles, makeClient, startServer, waitFor, type Client, type Server } from '../helpers'
import { mountLazyFs, requireLazyFs, unmountAll, type LazyFs } from './lazyfs'

beforeAll(requireLazyFs)
afterEach(async () => {
  await cleanup() // servers first: they hold files open on the mount
  await unmountAll()
})

async function ackedEdit(client: Client, line: string): Promise<void> {
  client.text.insert(client.text.length, line)
  await waitFor(() => client.tracker.isSaved(), 10_000, `ack for ${JSON.stringify(line)}`)
}

/** Kills the server and drops everything it had not synced. */
async function powerCut(server: Server, disk: LazyFs): Promise<void> {
  await server.kill('SIGKILL')
  await disk.clearCache()
}

describe('7. power loss (LazyFS)', () => {
  test('control: clear-cache drops unsynced data and keeps synced data', async () => {
    const disk = await mountLazyFs()
    const unsynced = path.join(disk.dir, 'unsynced.txt')
    const synced = path.join(disk.dir, 'synced.txt')
    fs.writeFileSync(unsynced, 'never synced')
    const fd = fs.openSync(synced, 'w')
    fs.writeSync(fd, 'synced')
    fs.fdatasyncSync(fd)
    fs.closeSync(fd)

    await disk.clearCache()
    expect(fs.readFileSync(unsynced, 'utf8')).toBe('')
    expect(fs.readFileSync(synced, 'utf8')).toBe('synced')
  })

  test('(a) acked edits, including a delete, survive a power cut', async () => {
    const disk = await mountLazyFs()
    let server = await startServer({ dataDir: disk.dir })
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    for (const line of ['one\n', 'two\n', 'three\n']) await ackedEdit(a, line)
    a.text.delete(0, 4)
    await waitFor(() => a.tracker.isSaved(), 10_000, 'ack for the delete')
    const acked = a.tracker.lastAcked()!
    a.destroy()

    await powerCut(server, disk)

    server = await startServer({ dataDir: disk.dir, port: server.port })
    const fresh = await freshClient(server.port, docId)
    expect(fresh.text.toString()).toBe('two\nthree\n')
    expect(covers(Y.snapshot(fresh.doc), acked)).toBe(true) // I3
  })

  test('(b) a created document survives a power cut', async () => {
    const disk = await mountLazyFs()
    let server = await startServer({ dataDir: disk.dir })
    const docId = await createDocument(server.port) // 201 is sent only after meta.json and log.0 are synced

    await powerCut(server, disk)

    server = await startServer({ dataDir: disk.dir, port: server.port })
    const res = await fetch(`http://localhost:${server.port}/api/docs/${docId}`)
    expect(res.status).toBe(200)
    const fresh = await freshClient(server.port, docId)
    expect(fresh.text.toString()).toBe('')
    await ackedEdit(fresh, 'still editable\n')
  })

  test('(c) acked edits survive a power cut right after compaction', async () => {
    const disk = await mountLazyFs()
    const env = { COMPACT_THRESHOLD: '5' }
    let server = await startServer({ dataDir: disk.dir, env })
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    // The sixth append pushes the counter past 5, so compaction runs before that edit is acked.
    // No append follows it: a later fdatasync on the new log would also sync the snapshot record
    // and hide a missing sync inside compaction.
    const lines = ['1\n', '2\n', '3\n', '4\n', '5\n', '6\n']
    for (const line of lines) await ackedEdit(a, line)
    const acked = a.tracker.lastAcked()!
    a.destroy()
    expect(logFiles(disk.dir, docId)).toEqual(['log.1']) // the snapshot is the only record left

    await powerCut(server, disk)

    server = await startServer({ dataDir: disk.dir, port: server.port, env })
    const fresh = await freshClient(server.port, docId)
    expect(fresh.text.toString()).toBe(lines.join(''))
    expect(covers(Y.snapshot(fresh.doc), acked)).toBe(true) // I3
  })
})
