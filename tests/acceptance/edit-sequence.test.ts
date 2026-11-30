// Acceptance script: fixed edit sequence (DESIGN.md 10.3). THE GATE. Author-owned.
//
// The sequence and EXPECTED are literals transcribed from the table in DESIGN.md 10.3.
// EXPECTED is never computed from a client, the server, or an oracle. If the implementation
// disagrees with it, the implementation is wrong. Agents: do not modify this file (Section 12).
import { afterEach, describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { covers } from '../../shared/src/durable'
import { readDocFromDisk } from '../../server/src/persistence'
import { cleanup, createDocument, freshClient, makeClient, startServer, tmpDataDir, waitFor, type Client } from '../helpers'

const EXPECTED = '# Title v2\nALPHA\nbeta\ndone\n'

/** Appends before A's step 9: steps 1, 3, and 6. The fourth append (step 9) is the one torn. */
const TORN_AFTER = 3

type Mode = 'disconnect-only' | 'server-killed' | 'torn-append'

/** Every given client has equal text and an ack that covers its local state. Timeout 5 s. */
async function barrier(...clients: Client[]): Promise<void> {
  await waitFor(
    () => clients.every((c) => c.tracker.isSaved() && c.text.toString() === clients[0].text.toString()),
    5000,
    'barrier'
  )
}

async function run(mode: Mode): Promise<void> {
  const dataDir = tmpDataDir()
  let server = await startServer({
    dataDir,
    env: mode === 'torn-append' ? { TEST_FAULT: `torn-append-after:${TORN_AFTER}` } : {}
  })
  const port = server.port
  const docId = await createDocument(port)

  const A = makeClient(port, docId, { clientID: 1 })
  const B = makeClient(port, docId, { clientID: 2 })

  // 1
  A.text.insert(0, 'Title\n')
  expect(A.text.toString()).toBe('Title\n')
  // 2
  await barrier(A, B)
  // 3
  B.text.insert(6, 'alpha\n')
  expect(B.text.toString()).toBe('Title\nalpha\n')
  // 4
  await barrier(A, B)
  // 5
  B.provider.disconnect()
  // 6
  A.text.insert(0, '# ')
  expect(A.text.toString()).toBe('# Title\nalpha\n')
  // 7
  B.text.insert(12, 'beta\n')
  expect(B.text.toString()).toBe('Title\nalpha\nbeta\n')
  // 8
  B.text.delete(6, 5)
  B.text.insert(6, 'ALPHA')
  expect(B.text.toString()).toBe('Title\nALPHA\nbeta\n')
  // 9
  A.text.insert(7, ' v2')
  expect(A.text.toString()).toBe('# Title v2\nalpha\n')

  if (mode !== 'disconnect-only') {
    // The server dies mid-edit: no ack wait.
    if (mode === 'server-killed') {
      await server.kill('SIGKILL')
    } else {
      const exit = await server.exited // killed itself halfway through the step 9 record
      expect(exit.signal).toBe('SIGKILL')
    }
    A.provider.disconnect() // B is already disconnected; neither can resend yet

    const ackedA = A.tracker.lastAcked()
    const ackedB = B.tracker.lastAcked()
    expect(ackedA).not.toBeNull()
    expect(ackedB).not.toBeNull()

    server = await startServer({ dataDir, port })

    // I3: before any surviving client reconnects, the server covers everything that was acked.
    const witness = await freshClient(port, docId)
    const afterRestart = Y.snapshot(witness.doc)
    expect(covers(afterRestart, ackedA!)).toBe(true)
    expect(covers(afterRestart, ackedB!)).toBe(true)
    witness.destroy()

    A.provider.connect()
  }

  // 10
  B.provider.connect()
  await barrier(A, B)
  // 11
  A.text.insert(22, 'done\n')
  // 12
  await barrier(A, B)

  expect(A.text.toString()).toBe(EXPECTED)
  expect(B.text.toString()).toBe(EXPECTED)
  const fresh = await freshClient(port, docId)
  expect(fresh.text.toString()).toBe(EXPECTED)
  expect(readDocFromDisk(dataDir, docId)).toBe(EXPECTED)
}

describe('acceptance: fixed edit sequence', () => {
  afterEach(cleanup)

  test('run 1: disconnect only', () => run('disconnect-only'))
  test('run 2: server killed mid-edit', () => run('server-killed'))
  test('run 3: torn append mid-edit', () => run('torn-append'))
})
