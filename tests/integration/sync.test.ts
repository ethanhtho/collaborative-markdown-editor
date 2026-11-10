import Database from 'better-sqlite3';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createDoc,
  makeClient,
  oracleText,
  rng,
  serverText,
  startServer,
  tempDbPath,
  waitConverged,
  waitFor,
  waitSynced,
  type ServerProc,
  type TestClient,
} from './helpers';

let server: ServerProc;
let db: ReturnType<typeof tempDbPath>;
const clients: TestClient[] = [];

function client(docId: string): TestClient {
  const c = makeClient(server.port, docId);
  clients.push(c);
  return c;
}

beforeAll(async () => {
  db = tempDbPath();
  server = await startServer({ dbPath: db.dbPath });
});
afterEach(() => {
  for (const c of clients.splice(0)) c.destroy();
});
afterAll(async () => {
  await server?.stop();
  db?.cleanup();
});

/** Two clients synced on a fresh doc with `base` as the starting text. */
async function pair(base: string): Promise<{ docId: string; a: TestClient; b: TestClient }> {
  const docId = await createDoc(server.port);
  const a = client(docId);
  const b = client(docId);
  await Promise.all([waitSynced(a), waitSynced(b)]);
  a.text.insert(0, base);
  await waitConverged([a, b]);
  return { docId, a, b };
}

/** Make edits truly concurrent: neither side sees the other's edit until both are done. */
async function concurrently(a: TestClient, b: TestClient, editA: () => void, editB: () => void) {
  a.provider.disconnect();
  b.provider.disconnect();
  editA();
  editB();
  a.provider.connect();
  b.provider.connect();
  return waitConverged([a, b]);
}

describe('1. real-time', () => {
  it('an insert on A appears on B (< 500 ms on localhost, G2)', async () => {
    const { a, b } = await pair('');
    const t0 = Date.now();
    a.text.insert(0, 'hello from A');
    await waitFor(() => b.text.toString() === 'hello from A', 'B sees A', 2_000);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('2. concurrent edits (I1 + stated outcome)', () => {
  it('(a) different positions: both markers present and intact', async () => {
    const { docId, a, b } = await pair('para one\n\npara two\n');
    const text = await concurrently(
      a,
      b,
      () => a.text.insert(a.text.toString().indexOf('one') + 3, ' [MARK-A]'),
      () => b.text.insert(b.text.toString().indexOf('two') + 3, ' [MARK-B]'),
    );
    expect(text).toBe('para one [MARK-A]\n\npara two [MARK-B]\n');
    expect(await serverText(server.port, docId)).toBe(text);
  });

  it('(b) same position: both markers present and contiguous, order unspecified', async () => {
    const { a, b } = await pair('start|end');
    const text = await concurrently(
      a,
      b,
      () => a.text.insert(6, '<<AAAAAAAA>>'),
      () => b.text.insert(6, '<<BBBBBBBB>>'),
    );
    expect(['start|<<AAAAAAAA>><<BBBBBBBB>>end', 'start|<<BBBBBBBB>><<AAAAAAAA>>end']).toContain(text);
  });

  it('(c) delete vs. insert: deleted text is gone, the concurrent insert survives', async () => {
    const { a, b } = await pair('0123456789 KEEP');
    const text = await concurrently(
      a,
      b,
      () => a.text.delete(0, 10),
      () => b.text.insert(5, 'MARKB'),
    );
    expect(text).toBe('MARKB KEEP');
  });

  it('(d) concurrent replace: both replacements present, original gone', async () => {
    const { a, b } = await pair('X');
    const text = await concurrently(
      a,
      b,
      () => {
        a.text.delete(0, 1);
        a.text.insert(0, 'Y');
      },
      () => {
        b.text.delete(0, 1);
        b.text.insert(0, 'Z');
      },
    );
    expect(['YZ', 'ZY']).toContain(text);
  });

  it.each([1, 2, 3])('(e) randomized: 3 clients, random edits and disconnects (seed %i)', async (seed) => {
    const rand = rng(seed);
    const docId = await createDoc(server.port);
    const cs = [client(docId), client(docId), client(docId)];
    await Promise.all(cs.map(waitSynced));
    const alphabet = 'abcdefghij \n';
    const randStr = () => Array.from({ length: 1 + Math.floor(rand() * 6) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');

    for (let round = 0; round < 25; round++) {
      for (const c of cs) {
        // Random connectivity for this round.
        if (rand() < 0.3) c.provider.disconnect();
        else if (!c.provider.shouldConnect) c.provider.connect();
        const ops = 1 + Math.floor(rand() * 3);
        for (let i = 0; i < ops; i++) {
          const len = c.text.length;
          const r = rand();
          const pos = Math.floor(rand() * (len + 1));
          if (r < 0.5 || len === 0) c.text.insert(pos, randStr());
          else if (r < 0.8) c.text.delete(Math.min(pos, len - 1), 1 + Math.floor(rand() * Math.min(5, len - Math.min(pos, len - 1))));
          else {
            const at = Math.min(pos, len - 1);
            c.doc.transact(() => {
              c.text.delete(at, 1);
              c.text.insert(at, randStr());
            });
          }
        }
      }
      await new Promise((r) => setTimeout(r, rand() * 30));
    }
    for (const c of cs) if (!c.provider.shouldConnect) c.provider.connect();

    const text = await waitConverged(cs, 15_000);
    expect(oracleText(cs)).toBe(text); // I2: every operation reflected
    expect(await serverText(server.port, docId)).toBe(text); // I1 includes the server
  });
});

describe('3. disconnect and reconnect', () => {
  it('B misses A edits while offline, edits offline itself, and both converge with all edits', async () => {
    const { docId, a, b } = await pair('# Title\n\nsection A\n\nsection B\n');
    b.provider.disconnect();
    await waitFor(() => !b.provider.wsconnected, 'B offline');

    a.text.insert(a.text.toString().indexOf('section A') + 9, ' [A-WHILE-B-OFFLINE]');
    await new Promise((r) => setTimeout(r, 100));
    expect(b.text.toString()).not.toContain('[A-WHILE-B-OFFLINE]');
    b.text.insert(b.text.toString().indexOf('section B') + 9, ' [B-OFFLINE-EDIT]');

    b.provider.connect();
    const text = await waitConverged([a, b]);
    expect(text).toBe('# Title\n\nsection A [A-WHILE-B-OFFLINE]\n\nsection B [B-OFFLINE-EDIT]\n');
    expect(await serverText(server.port, docId)).toBe(text);
  });
});

describe('5. unknown IDs (I4)', () => {
  function tryConnect(path: string): Promise<number | 'open'> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`);
      ws.on('open', () => {
        ws.close();
        resolve('open');
      });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? -1));
      ws.on('error', () => {});
    });
  }

  it('rejects never-created, malformed, and wrong-path IDs and creates no rows', async () => {
    const countDocs = () => {
      const d = new Database(db.dbPath, { readonly: true });
      try {
        return {
          docs: (d.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n,
          neverCreated: (d.prepare("SELECT COUNT(*) AS n FROM documents WHERE id = 'NeverCreated'").get() as { n: number }).n,
          updates: (d.prepare("SELECT COUNT(*) AS n FROM updates WHERE doc_id = 'NeverCreated'").get() as { n: number }).n,
        };
      } finally {
        d.close();
      }
    };
    const before = countDocs();
    expect(await tryConnect('/ws/NeverCreated')).toBe(404);
    expect(await tryConnect('/ws/NeverCreated?foo=bar')).toBe(404);
    expect(await tryConnect('/ws/bad')).toBe(404);
    expect(await tryConnect('/ws/../../etc/passwd')).toBe(404);
    expect(await tryConnect('/NeverCreated')).toBe(404);

    // A real provider also never syncs against an unknown doc.
    const c = client('NeverCreated');
    await new Promise((r) => setTimeout(r, 500));
    expect(c.provider.synced).toBe(false);

    expect(countDocs()).toEqual(before);
    expect(before.neverCreated).toBe(0);
    expect(before.updates).toBe(0);
  });

  it('accepts a created ID, including with provider query params', async () => {
    const docId = await createDoc(server.port);
    expect(await tryConnect(`/ws/${docId}?x=1`)).toBe('open');
  });
});
