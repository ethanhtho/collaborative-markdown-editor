// Integration tests 1, 2, 3, 5, 6 (DESIGN.md 10.2): headless clients against the real server.
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { readDocFromDisk } from '../../server/src/persistence'
import {
  converged,
  createDocument,
  freshClient,
  makeClient,
  rawConnect,
  sleep,
  startServer,
  tmpDataDir,
  waitFor,
  type Client,
  type Server
} from '../helpers'

let server: Server
let clients: Client[] = []

beforeAll(async () => {
  server = await startServer({ dataDir: tmpDataDir() })
})
afterAll(() => server.kill('SIGKILL'))
afterEach(() => {
  for (const c of clients) c.destroy()
  clients = []
})

async function open(count: number): Promise<{ docId: string; all: Client[] }> {
  const docId = await createDocument(server.port)
  const all = Array.from({ length: count }, () => makeClient(server.port, docId))
  clients.push(...all)
  await converged(all)
  return { docId, all }
}

/** Both clients edit while disconnected from each other, so the edits are truly concurrent. */
async function concurrently(a: Client, b: Client, editA: () => void, editB: () => void): Promise<void> {
  a.provider.disconnect()
  b.provider.disconnect()
  editA()
  editB()
  a.provider.connect()
  b.provider.connect()
  await converged([a, b])
}

/** I1 against the server too: a fresh client and the disk agree with the given clients. */
async function expectServerHas(docId: string, text: string): Promise<void> {
  const fresh = await freshClient(server.port, docId)
  clients.push(fresh)
  expect(fresh.text.toString()).toBe(text)
  expect(readDocFromDisk(server.dataDir, docId)).toBe(text)
}

describe('1. real-time', () => {
  test('A inserts text; B sees it', async () => {
    const { docId, all } = await open(2)
    const [a, b] = all
    const start = Date.now()
    a.text.insert(0, 'hello from A')
    await waitFor(() => b.text.toString() === 'hello from A', 5000, 'B to see the edit')
    expect(Date.now() - start).toBeLessThan(500) // G2
    await converged(all)
    await expectServerHas(docId, 'hello from A')
  })
})

describe('2. concurrent edits', () => {
  test('(a) different positions: both markers present and intact', async () => {
    const { docId, all } = await open(2)
    const [a, b] = all
    a.text.insert(0, 'para one\n\npara two\n')
    await converged(all)
    await concurrently(
      a,
      b,
      () => a.text.insert(4, '[A-MARK]'),
      () => b.text.insert(14, '[B-MARK]')
    )
    expect(a.text.toString()).toBe('para[A-MARK] one\n\npara[B-MARK] two\n')
    expect(b.text.toString()).toBe(a.text.toString())
    await expectServerHas(docId, a.text.toString())
  })

  test('(b) same position: both markers present, each contiguous', async () => {
    const { docId, all } = await open(2)
    const [a, b] = all
    a.text.insert(0, 'start end')
    await converged(all)
    await concurrently(
      a,
      b,
      () => a.text.insert(6, '[A-MARK]'),
      () => b.text.insert(6, '[B-MARK]')
    )
    const text = a.text.toString()
    expect(b.text.toString()).toBe(text)
    expect(text).toContain('[A-MARK]')
    expect(text).toContain('[B-MARK]')
    expect(text).toHaveLength('start end'.length + 16)
    expect(text.replace('[A-MARK]', '').replace('[B-MARK]', '')).toBe('start end') // order unspecified
    await expectServerHas(docId, text)
  })

  test('(c) delete vs. insert: the deleted text is gone and the marker survives', async () => {
    const { docId, all } = await open(2)
    const [a, b] = all
    a.text.insert(0, 'one two three four')
    await converged(all)
    await concurrently(
      a,
      b,
      () => a.text.delete(4, 10), // "two three "
      () => b.text.insert(8, '[B-MARK]') // inside the range A deletes
    )
    expect(a.text.toString()).toBe('one [B-MARK]four')
    expect(b.text.toString()).toBe('one [B-MARK]four')
    await expectServerHas(docId, 'one [B-MARK]four')
  })

  test('(d) concurrent replace: Y and Z present, X gone', async () => {
    const { docId, all } = await open(2)
    const [a, b] = all
    a.text.insert(0, 'X')
    await converged(all)
    const replace = (c: Client, by: string) => () => {
      c.text.delete(0, 1)
      c.text.insert(0, by)
    }
    await concurrently(a, b, replace(a, 'Y'), replace(b, 'Z'))
    const text = a.text.toString()
    expect(b.text.toString()).toBe(text)
    expect([...text].sort().join('')).toBe('YZ')
    await expectServerHas(docId, text)
  })

  test('(e) randomized: 3 clients converge (I1) and match the update oracle (I2)', async () => {
    const { docId, all } = await open(3)
    // Deterministic PRNG (mulberry32) so a failure can be replayed.
    let seed = 0x5eed1234
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const int = (n: number) => Math.floor(rand() * n)
    const word = () => Array.from({ length: 1 + int(6) }, () => 'abcdefghij \n'[int(12)]).join('')

    for (let round = 0; round < 40; round++) {
      for (const c of all) {
        if (rand() < 0.2) {
          if (c.provider.shouldConnect) c.provider.disconnect()
          else c.provider.connect()
        }
        for (let op = 1 + int(3); op > 0; op--) {
          const len = c.text.length
          const kind = int(3)
          if (kind === 0 || len === 0) {
            c.text.insert(int(len + 1), word())
          } else {
            const at = int(len)
            const count = 1 + int(Math.min(5, len - at))
            c.doc.transact(() => {
              c.text.delete(at, count)
              if (kind === 2) c.text.insert(at, word())
            })
          }
        }
      }
      await sleep(int(15))
    }
    for (const c of all) c.provider.connect()
    await converged(all, 10_000)

    const text = all[0].text.toString()
    expect(text.length).toBeGreaterThan(0)
    const oracle = new Y.Doc()
    for (const c of all) for (const update of c.emitted) Y.applyUpdate(oracle, update)
    expect(oracle.getText('content').toString()).toBe(text)
    for (const c of all) expect(c.text.toString()).toBe(text)
    await expectServerHas(docId, text)
  })
})

describe('3. disconnect', () => {
  test('B misses edits and makes offline edits; both converge with both sets of markers', async () => {
    const { docId, all } = await open(2)
    const [a, b] = all
    a.text.insert(0, 'para one\n\npara two\n')
    await converged(all)

    b.provider.disconnect()
    a.text.insert(8, ' [A1]')
    a.text.insert(0, '[A2] ')
    b.text.insert(19, '[B2]\n') // end of the second paragraph
    b.text.insert(10, '[B1] ') // start of "para two"
    await sleep(100)
    expect(b.text.toString()).not.toContain('[A1]') // B really is offline
    expect(b.tracker.isSaved()).toBe(false)

    b.provider.connect()
    await converged(all)
    expect(a.text.toString()).toBe('[A2] para one [A1]\n\n[B1] para two\n[B2]\n')
    expect(b.text.toString()).toBe(a.text.toString())
    await expectServerHas(docId, a.text.toString())
  })
})

describe('5. unknown and invalid ids (I4)', () => {
  test('a never-created id is rejected and creates no files', async () => {
    const docsDir = path.join(server.dataDir, 'docs')
    const before = fs.readdirSync(docsDir).sort()

    const unknown = await rawConnect(`ws://localhost:${server.port}/ws/neverCreated`)
    expect(unknown.opened).toBe(false)
    expect(unknown.httpStatus).toBe(404)
    const invalid = await rawConnect(`ws://localhost:${server.port}/ws/not-a-valid-id!`)
    expect(invalid).toMatchObject({ opened: false, httpStatus: 400 })
    const traversal = await rawConnect(`ws://localhost:${server.port}/ws/..%2F..%2Fetc`)
    expect(traversal).toMatchObject({ opened: false, httpStatus: 400 })

    expect(fs.readdirSync(docsDir).sort()).toEqual(before)
    expect((await fetch(`http://localhost:${server.port}/api/docs/neverCreated`)).status).toBe(404)
    expect((await fetch(`http://localhost:${server.port}/api/docs/bad`)).status).toBe(400)
  })

  test('a created id reports its metadata', async () => {
    const docId = await createDocument(server.port)
    const res = await fetch(`http://localhost:${server.port}/api/docs/${docId}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { id: string; createdAt: number }
    expect(body.id).toBe(docId)
    expect(Math.abs(Date.now() - body.createdAt)).toBeLessThan(60_000)
  })
})

describe('6. durable acks', () => {
  test('a client with nothing new is saved from the on-connect ack', async () => {
    const { all } = await open(1)
    expect(all[0].tracker.isSaved()).toBe(true)
    expect(all[0].text.toString()).toBe('')
  })

  test('an insert is unsaved until its ack, and then the disk holds it', async () => {
    const { docId, all } = await open(1)
    const [a] = all
    a.text.insert(0, 'durable?')
    expect(a.tracker.isSaved()).toBe(false)
    await waitFor(() => a.tracker.isSaved(), 5000, 'ack for the insert')
    expect(readDocFromDisk(server.dataDir, docId)).toBe('durable?')
  })

  test('a delete-only edit is unsaved until its ack, and then the disk holds it', async () => {
    const { docId, all } = await open(1)
    const [a] = all
    a.text.insert(0, 'delete me not')
    await converged(all)
    a.text.delete(0, 7)
    expect(a.tracker.isSaved()).toBe(false)
    await waitFor(() => a.tracker.isSaved(), 5000, 'ack for the delete')
    expect(readDocFromDisk(server.dataDir, docId)).toBe('me not')
  })

  test('offline edits stay unsaved until the client reconnects', async () => {
    const { docId, all } = await open(1)
    const [a] = all
    a.provider.disconnect()
    a.text.insert(0, 'written offline')
    await sleep(300)
    expect(a.tracker.isSaved()).toBe(false)
    expect(readDocFromDisk(server.dataDir, docId)).toBe('')
    a.provider.connect()
    await waitFor(() => a.tracker.isSaved(), 5000, 'ack after reconnect')
    expect(readDocFromDisk(server.dataDir, docId)).toBe('written offline')
  })

  test("acks also cover other clients' edits", async () => {
    const { all } = await open(2)
    const [a, b] = all
    b.text.insert(0, 'from B')
    await waitFor(() => a.text.toString() === 'from B', 5000, 'A to see the edit')
    await waitFor(() => a.tracker.isSaved(), 5000, "A's ack")
    expect(Y.equalSnapshots(a.tracker.lastAcked()!, Y.snapshot(a.doc))).toBe(true)
  })
})
