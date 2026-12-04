// GET /api/docs/:id/history and restore against the real server (DESIGN.md 4.2, 7.3).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest'
import { restoreText } from '../../client/src/lib/restore'
import { readDocFromDisk } from '../../server/src/persistence'
import { converged, createDocument, freshClient, logFiles, makeClient, startServer, tmpDataDir, type Client, type Server } from '../helpers'

interface HistoryView {
  generation: number
  records: number
  upTo: number
  text: string
}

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

const historyUrl = (docId: string, query = '') => `http://localhost:${server.port}/api/docs/${docId}/history${query}`

async function history(docId: string, query = ''): Promise<HistoryView> {
  const res = await fetch(historyUrl(docId, query))
  expect(res.status).toBe(200)
  return (await res.json()) as HistoryView
}

describe('history route', () => {
  test('replays saved records while the document is open, and changes nothing', async () => {
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    clients.push(a)
    await converged([a])
    for (const word of ['one ', 'two ', 'three']) {
      a.text.insert(a.text.length, word)
      await converged([a])
    }
    const filesBefore = logFiles(server.dataDir, docId)

    const full = await history(docId)
    expect(full).toMatchObject({ generation: 0, text: 'one two three' })
    expect(full.upTo).toBe(full.records)
    expect(full.records).toBeGreaterThanOrEqual(3)
    expect((await history(docId, '?upTo=0')).text).toBe('')
    expect((await history(docId, `?upTo=${full.records + 10}`)).upTo).toBe(full.records)
    // Edits only appended at the end, so every step is a prefix of the final text.
    for (let n = 1; n <= full.records; n++) {
      expect('one two three'.startsWith((await history(docId, `?upTo=${n}`)).text)).toBe(true)
    }

    expect(logFiles(server.dataDir, docId)).toEqual(filesBefore)
    expect(readDocFromDisk(server.dataDir, docId)).toBe('one two three')

    // The open document keeps working, and the next edit is the next record.
    a.text.insert(a.text.length, '!')
    await converged([a])
    expect(await history(docId)).toMatchObject({ records: full.records + 1, text: 'one two three!' })
  })

  test('a restore reaches every client and the disk as one new record', async () => {
    const docId = await createDocument(server.port)
    const a = makeClient(server.port, docId)
    const b = makeClient(server.port, docId)
    clients.push(a, b)
    await converged([a, b])
    a.text.insert(0, 'version one')
    await converged([a, b])
    const old = await history(docId)
    b.text.insert(b.text.length, ', then version two')
    await converged([a, b])
    const before = await history(docId)

    restoreText(a.text, old.text)
    await converged([a, b])

    expect(b.text.toString()).toBe('version one')
    expect(readDocFromDisk(server.dataDir, docId)).toBe('version one')
    const fresh = await freshClient(server.port, docId)
    clients.push(fresh)
    expect(fresh.text.toString()).toBe('version one')
    expect(await history(docId)).toMatchObject({ records: before.records + 1, text: 'version one' })
    // Nothing before the restore is lost.
    expect((await history(docId, `?upTo=${before.records}`)).text).toBe('version one, then version two')
  })

  test('rejects bad requests', async () => {
    const docId = await createDocument(server.port)
    for (const query of ['?upTo=-1', '?upTo=abc', '?upTo=1.5', '?upTo=']) {
      expect((await fetch(historyUrl(docId, query))).status).toBe(400)
    }
    expect((await fetch(historyUrl('neverCreated'))).status).toBe(404)
    expect((await fetch(historyUrl('bad'))).status).toBe(400)
    expect((await fetch(historyUrl(docId), { method: 'POST' })).status).toBe(405)
  })
})
