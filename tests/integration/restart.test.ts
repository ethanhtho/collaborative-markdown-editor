import { afterEach, describe, expect, it } from 'vitest';
import {
  committedText,
  createDoc,
  makeClient,
  serverText,
  startServer,
  tempDbPath,
  waitCommitted,
  waitConverged,
  waitFor,
  waitSynced,
  type ServerProc,
  type TestClient,
} from './helpers';

/**
 * DESIGN §10.2 test 4. Pattern: establish a committed checkpoint (read from the DB through a
 * separate connection), destroy every original client so none can resend lost updates and mask a
 * persistence bug, then verify with a fresh client after restart.
 */

const servers: ServerProc[] = [];
const clients: TestClient[] = [];
const cleanups: (() => void)[] = [];

async function start(dbPath: string, opts: { port?: number; env?: Record<string, string> } = {}) {
  const s = await startServer({ dbPath, ...opts });
  servers.push(s);
  return s;
}
function client(port: number, docId: string) {
  const c = makeClient(port, docId);
  clients.push(c);
  return c;
}
function destroyClients() {
  for (const c of clients.splice(0)) c.destroy();
}
function tmp() {
  const t = tempDbPath();
  cleanups.push(t.cleanup);
  return t.dbPath;
}

afterEach(async () => {
  destroyClients();
  for (const s of servers.splice(0)) await s.stop('SIGKILL');
  for (const c of cleanups.splice(0)) c();
});

/** Edits through a live client, then waits until they are durably committed. */
async function editAndCheckpoint(dbPath: string, port: number, docId: string, edits: string[]): Promise<string> {
  const a = client(port, docId);
  await waitSynced(a);
  for (const e of edits) a.text.insert(a.text.length, e);
  const expected = a.text.toString();
  await waitCommitted(dbPath, docId, expected);
  return expected;
}

describe('4. restart / crash (I3)', () => {
  it.each(['SIGTERM', 'SIGKILL'] as const)('(a/b) checkpoint → destroy clients → %s → restart → fresh client matches', async (signal) => {
    const dbPath = tmp();
    const s1 = await start(dbPath);
    const docId = await createDoc(s1.port);
    const expected = await editAndCheckpoint(dbPath, s1.port, docId, ['# Notes\n', '- one\n', '- two\n']);
    destroyClients();

    const code = await s1.stop(signal);
    expect(code).toBe(signal === 'SIGTERM' ? 0 : 'SIGKILL');
    if (signal === 'SIGTERM') expect(s1.output()).toContain('received SIGTERM');

    const s2 = await start(dbPath);
    expect(await serverText(s2.port, docId)).toBe(expected);
    // Metadata survives too.
    expect((await fetch(`http://127.0.0.1:${s2.port}/api/docs/${docId}`)).status).toBe(200);
  });

  it('(c) crash window: a surviving client resends updates the server lost', async () => {
    const dbPath = tmp();
    const s1 = await start(dbPath);
    const docId = await createDoc(s1.port);
    const a = client(s1.port, docId);
    await waitSynced(a);
    a.text.insert(0, 'committed? maybe. ');
    // No checkpoint: kill immediately. Some or all of A's edit may not be on disk.
    await s1.stop('SIGKILL');
    a.text.insert(a.text.length, 'typed while server down');
    const expected = a.text.toString();

    const s2 = await start(dbPath, { port: s1.port }); // same port so A's provider reconnects
    await waitFor(() => a.provider.synced, 'A reconnected', 10_000);
    // A's reconnect sync pushes everything the server is missing.
    await waitCommitted(dbPath, docId, expected);
    a.destroy();
    expect(await serverText(s2.port, docId)).toBe(expected);
  });

  it('(d) crash mid-compaction: transaction rolls back, every committed append survives', async () => {
    const dbPath = tmp();
    const env = { TEST_FAULT: 'crash-in-compaction', COMPACT_THRESHOLD: '5' };
    const s1 = await start(dbPath, { env });
    const docId = await createDoc(s1.port);
    // 5 single-insert transactions → 5 rows, at the threshold but not past it.
    const checkpoint = await editAndCheckpoint(dbPath, s1.port, docId, ['a', 'b', 'c', 'd', 'e']);
    expect(committedText(dbPath, docId).rows).toBe(5);
    destroyClients();

    // The 6th append commits, then pushes the count past 5 and triggers compaction → SIGKILL inside it.
    const b = client(s1.port, docId);
    await waitSynced(b);
    expect(b.text.toString()).toBe(checkpoint);
    b.text.insert(b.text.length, 'f');
    expect(await s1.exited).toBe('SIGKILL');
    expect(s1.output()).toContain('TEST_FAULT: crashing inside compaction transaction');
    destroyClients(); // B must not be able to repair the DB

    // Inspect the file before any server touches it again: old rows intact, nothing half-done.
    const afterCrash = committedText(dbPath, docId);
    expect(afterCrash.rows).toBe(6);
    expect(afterCrash.text).toBe('abcdef');

    const s2 = await start(dbPath, { env: { COMPACT_THRESHOLD: '5' } });
    expect(await serverText(s2.port, docId)).toBe('abcdef');

    // Without the fault, compaction now succeeds: the observer's disconnect unloads the room with
    // 6 rows (> threshold), which compacts on unload (DESIGN §6.4).
    await waitFor(() => committedText(dbPath, docId).rows === 1, 'compaction to one row');
    expect(committedText(dbPath, docId).text).toBe('abcdef');

    // And the compacted log keeps accepting appends.
    const c = client(s2.port, docId);
    await waitSynced(c);
    c.text.insert(c.text.length, 'g');
    await waitCommitted(dbPath, docId, 'abcdefg');
    expect(committedText(dbPath, docId).rows).toBe(2);
  });

  it('(e) append failure is fail-stop; restart + client resend recovers everything', async () => {
    const dbPath = tmp();
    const s1 = await start(dbPath, { env: { TEST_FAULT: 'append-fail-after:3' } });
    const docId = await createDoc(s1.port);
    const a = client(s1.port, docId);
    await waitSynced(a);
    for (const ch of ['1', '2', '3']) a.text.insert(a.text.length, ch);
    await waitCommitted(dbPath, docId, '123');

    a.text.insert(a.text.length, '4'); // 4th append fails
    expect(await s1.exited).toBe(1);
    expect(s1.output()).toMatch(/FATAL persistence: append failed doc=\S+: .*TEST_FAULT/);
    await waitFor(() => !a.provider.wsconnected, 'A offline');
    expect(committedText(dbPath, docId).text).toBe('123');

    a.text.insert(a.text.length, '5'); // typed while offline
    const s2 = await start(dbPath, { port: s1.port });
    await waitFor(() => a.provider.synced, 'A reconnected', 10_000);
    await waitCommitted(dbPath, docId, '12345');
    a.destroy();
    expect(await serverText(s2.port, docId)).toBe('12345');
  });

  it('room unload and reload does not grow the log', async () => {
    const dbPath = tmp();
    const s1 = await start(dbPath);
    const docId = await createDoc(s1.port);
    await editAndCheckpoint(dbPath, s1.port, docId, ['x', 'y', 'z']);
    destroyClients();
    const rows = committedText(dbPath, docId).rows;
    for (let i = 0; i < 3; i++) {
      // Each open loads the room from the DB; each close unloads it.
      expect(await serverText(s1.port, docId)).toBe('xyz');
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(committedText(dbPath, docId).rows).toBe(rows);
  });
});

describe('two clients across a restart', () => {
  it('both clients converge after the server restarts underneath them', async () => {
    const dbPath = tmp();
    const s1 = await start(dbPath);
    const docId = await createDoc(s1.port);
    const a = client(s1.port, docId);
    const b = client(s1.port, docId);
    await Promise.all([waitSynced(a), waitSynced(b)]);
    a.text.insert(0, 'A1 ');
    await waitConverged([a, b]);
    await s1.stop('SIGTERM');
    a.text.insert(a.text.length, 'A-offline ');
    b.text.insert(0, 'B-offline ');
    await start(dbPath, { port: s1.port });
    const text = await waitConverged([a, b]);
    expect(text).toContain('A1 ');
    expect(text).toContain('A-offline ');
    expect(text).toContain('B-offline ');
  });
});
