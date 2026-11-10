import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const entry = path.join(root, 'server/src/index.ts');

export function tempDbPath(): { dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-int-'));
  return { dbPath: path.join(dir, 'docs.sqlite'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export interface ServerProc {
  port: number;
  proc: ChildProcess;
  output: () => string;
  /** Resolves with the exit code (or signal name) when the process exits. */
  exited: Promise<number | string>;
  stop: (signal?: NodeJS.Signals) => Promise<number | string>;
}

/** Starts the real server as a child process (so it can be hard-killed). */
export async function startServer(opts: {
  dbPath: string;
  port?: number;
  env?: Record<string, string>;
}): Promise<ServerProc> {
  // Single process (`node --import tsx`), not the `tsx` CLI: the CLI runs the server in a child
  // process, so signals sent to it (especially SIGKILL) would not reach the real server.
  const proc = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(opts.port ?? 0),
      DB_PATH: opts.dbPath,
      ...opts.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  proc.stdout!.on('data', (d) => (out += d));
  proc.stderr!.on('data', (d) => (out += d));
  const exited = new Promise<number | string>((resolve) =>
    proc.on('exit', (code, signal) => resolve(code ?? signal ?? 'unknown')),
  );
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 15_000);
    const onData = () => {
      const m = /LISTENING (\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    };
    proc.stdout!.on('data', onData);
    exited.then(() => reject(new Error(`server exited during startup:\n${out}`)));
  });
  return {
    port,
    proc,
    output: () => out,
    exited,
    stop: async (signal = 'SIGTERM') => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
      return exited;
    },
  };
}

export async function createDoc(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/api/docs`, { method: 'POST' });
  if (res.status !== 201) throw new Error(`create failed: ${res.status}`);
  return ((await res.json()) as { id: string }).id;
}

export interface TestClient {
  doc: Y.Doc;
  text: Y.Text;
  provider: WebsocketProvider;
  /** Every update this client's doc emitted (local and remote), for the I2 oracle. */
  updates: Uint8Array[];
  destroy: () => void;
}

export function makeClient(port: number, docId: string, opts: { connect?: boolean } = {}): TestClient {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/ws`, docId, doc, {
    WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    disableBc: true,
    connect: opts.connect ?? true,
    maxBackoffTime: 300,
  });
  return {
    doc,
    text: doc.getText('content'),
    provider,
    updates,
    destroy: () => {
      provider.destroy();
      doc.destroy();
    },
  };
}

export async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const waitSynced = (c: TestClient) => waitFor(() => c.provider.synced, 'client synced');

/** I1: all clients synced and holding identical text. */
export async function waitConverged(clients: TestClient[], timeoutMs = 10_000): Promise<string> {
  await waitFor(
    () =>
      clients.every((c) => c.provider.synced) &&
      clients.every((c) => c.text.toString() === clients[0]!.text.toString()),
    'convergence',
    timeoutMs,
  );
  return clients[0]!.text.toString();
}

/** Opens a fresh observer client, waits for its initial sync, returns the server's text, and closes it. */
export async function serverText(port: number, docId: string): Promise<string> {
  const c = makeClient(port, docId);
  try {
    await waitSynced(c);
    // Sync step 2 from the server is applied before `synced` flips, so the text is complete here.
    return c.text.toString();
  } finally {
    c.destroy();
  }
}

/** I2 oracle: apply every update every client produced to a fresh doc. */
export function oracleText(clients: TestClient[]): string {
  const doc = new Y.Doc();
  for (const c of clients) for (const u of c.updates) Y.applyUpdate(doc, u);
  return doc.getText('content').toString();
}

/** Reads what is durably committed in the DB, via a separate read-only connection. */
export function committedText(dbPath: string, docId: string): { text: string; rows: number } {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT data FROM updates WHERE doc_id = ? ORDER BY seq').all(docId) as { data: Buffer }[];
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.data));
    return { text: doc.getText('content').toString(), rows: rows.length };
  } finally {
    db.close();
  }
}

/** DESIGN §10.2 test 4: wait until `expected` is durably committed. */
export async function waitCommitted(dbPath: string, docId: string, expected: string): Promise<void> {
  await waitFor(() => committedText(dbPath, docId).text === expected, `committed checkpoint "${expected.slice(0, 40)}"`, 5_000);
}

/** Deterministic PRNG (mulberry32) so randomized failures are reproducible from the seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
