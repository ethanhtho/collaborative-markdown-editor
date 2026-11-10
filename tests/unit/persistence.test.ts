import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as Y from 'yjs';
import { Persistence } from '../../server/src/persistence';
import { createRoomPersistence } from '../../server/src/rooms';

let dir: string;
let dbPath: string;
const open: Persistence[] = [];

function openDb(hooks = {}): Persistence {
  const p = new Persistence(dbPath, hooks);
  open.push(p);
  return p;
}

/** Edits a client-side doc and returns the updates it produced, like a real client would send. */
function clientEdits(edits: (t: Y.Text) => void): { doc: Y.Doc; updates: Uint8Array[] } {
  const doc = new Y.Doc();
  const updates: Uint8Array[] = [];
  doc.on('update', (u: Uint8Array) => updates.push(u));
  edits(doc.getText('content'));
  return { doc, updates };
}

function replay(p: Persistence, docId: string): string {
  const doc = new Y.Doc();
  for (const u of p.loadUpdates(docId)) Y.applyUpdate(doc, u);
  return doc.getText('content').toString();
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-unit-'));
  dbPath = path.join(dir, 'test.sqlite');
});
afterEach(() => {
  for (const p of open.splice(0)) p.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Persistence', () => {
  it('creates and looks up documents', () => {
    const p = openDb();
    p.createDocument('abcdefghijkl', 42);
    expect(p.getDocument('abcdefghijkl')).toEqual({ id: 'abcdefghijkl', createdAt: 42 });
    expect(p.getDocument('zzzzzzzzzzzz')).toBeUndefined();
  });

  it('puts the database file in WAL mode', () => {
    // journal_mode is persistent in the file; synchronous=FULL is per-connection and not observable here.
    const p = openDb();
    p.createDocument('abcdefghijkl');
    const db = new Database(dbPath, { readonly: true });
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.close();
  });

  it('append + load round-trips byte-for-byte', () => {
    const p = openDb();
    p.createDocument('abcdefghijkl');
    const { updates } = clientEdits((t) => {
      t.insert(0, 'hello');
      t.insert(5, ' world');
    });
    for (const u of updates) p.appendUpdate('abcdefghijkl', u);
    expect(p.loadUpdates('abcdefghijkl')).toEqual(updates);
  });

  it('load replays to the right text, across reopen', () => {
    let p = openDb();
    p.createDocument('abcdefghijkl');
    const { doc, updates } = clientEdits((t) => {
      t.insert(0, 'hello world');
      t.delete(0, 6);
      t.insert(0, 'goodbye ');
    });
    for (const u of updates) p.appendUpdate('abcdefghijkl', u);
    p.close();
    p = openDb();
    expect(replay(p, 'abcdefghijkl')).toBe(doc.getText('content').toString());
    expect(replay(p, 'abcdefghijkl')).toBe('goodbye world');
  });

  it('rejects updates for documents that do not exist (FK)', () => {
    const p = openDb();
    const { updates } = clientEdits((t) => t.insert(0, 'x'));
    expect(() => p.appendUpdate('nonexistent0', updates[0]!)).toThrow();
  });

  it('compaction leaves identical text in a single row', () => {
    const p = openDb();
    p.createDocument('abcdefghijkl');
    const { doc, updates } = clientEdits((t) => {
      for (let i = 0; i < 50; i++) t.insert(t.length, `line ${i}\n`);
      t.delete(0, 20);
    });
    for (const u of updates) p.appendUpdate('abcdefghijkl', u);
    const before = replay(p, 'abcdefghijkl');
    p.compact('abcdefghijkl', doc);
    expect(p.countUpdates('abcdefghijkl')).toBe(1);
    expect(replay(p, 'abcdefghijkl')).toBe(before);
  });

  it('compaction aborted mid-way (throw inside the transaction) leaves the old rows intact', () => {
    // Checks the rollback logic only; a real crash mid-compaction is integration test 4d.
    const p = openDb({
      compactAfterDelete: () => {
        throw new Error('boom');
      },
    });
    p.createDocument('abcdefghijkl');
    const { doc, updates } = clientEdits((t) => {
      for (let i = 0; i < 10; i++) t.insert(t.length, `${i}`);
    });
    for (const u of updates) p.appendUpdate('abcdefghijkl', u);
    const rowsBefore = p.loadUpdates('abcdefghijkl');
    expect(() => p.compact('abcdefghijkl', doc)).toThrow('boom');
    expect(p.loadUpdates('abcdefghijkl')).toEqual(rowsBefore);
    expect(replay(p, 'abcdefghijkl')).toBe('0123456789');
  });

  it('compaction only touches its own document', () => {
    const p = openDb();
    p.createDocument('aaaaaaaaaaaa');
    p.createDocument('bbbbbbbbbbbb');
    const a = clientEdits((t) => {
      t.insert(0, 'a');
      t.insert(1, 'a');
    });
    const b = clientEdits((t) => {
      t.insert(0, 'b');
      t.insert(1, 'b');
    });
    for (const u of a.updates) p.appendUpdate('aaaaaaaaaaaa', u);
    for (const u of b.updates) p.appendUpdate('bbbbbbbbbbbb', u);
    p.compact('aaaaaaaaaaaa', a.doc);
    expect(p.countUpdates('aaaaaaaaaaaa')).toBe(1);
    expect(p.countUpdates('bbbbbbbbbbbb')).toBe(2);
    expect(replay(p, 'bbbbbbbbbbbb')).toBe('bb');
  });
});

describe('room persistence (bindState / write path)', () => {
  function bind(p: Persistence, docId: string, opts: Partial<Parameters<typeof createRoomPersistence>[0]> = {}) {
    const rooms = createRoomPersistence({ persistence: p, compactThreshold: 500, log: () => {}, ...opts });
    const doc = new Y.Doc();
    rooms.bindState(docId, doc);
    return { rooms, doc };
  }

  it('persists every update applied to the server doc', () => {
    const p = openDb();
    p.createDocument('abcdefghijkl');
    const { doc } = bind(p, 'abcdefghijkl');
    const client = clientEdits((t) => {
      t.insert(0, 'abc');
      t.insert(3, 'def');
    });
    for (const u of client.updates) Y.applyUpdate(doc, u);
    expect(p.countUpdates('abcdefghijkl')).toBe(2);
    expect(replay(p, 'abcdefghijkl')).toBe('abcdef');
  });

  it('loading does not append rows (open → unload → open)', async () => {
    const p = openDb();
    p.createDocument('abcdefghijkl');
    const first = bind(p, 'abcdefghijkl');
    for (const u of clientEdits((t) => {
      t.insert(0, 'one');
      t.insert(3, ' two');
      t.insert(7, ' three');
    }).updates)
      Y.applyUpdate(first.doc, u);
    const rows = p.countUpdates('abcdefghijkl');
    expect(rows).toBe(3);
    await first.rooms.writeState('abcdefghijkl', first.doc);
    first.doc.destroy();

    for (let i = 0; i < 3; i++) {
      const again = bind(p, 'abcdefghijkl');
      expect(again.doc.getText('content').toString()).toBe('one two three');
      expect(p.countUpdates('abcdefghijkl')).toBe(rows);
      await again.rooms.writeState('abcdefghijkl', again.doc);
      again.doc.destroy();
    }
  });

  it('compacts once the row count passes the threshold, preserving text', () => {
    const p = openDb();
    p.createDocument('abcdefghijkl');
    const { doc } = bind(p, 'abcdefghijkl', { compactThreshold: 5 });
    const client = clientEdits((t) => {
      for (let i = 0; i < 6; i++) t.insert(t.length, String(i));
    });
    for (const u of client.updates.slice(0, 5)) Y.applyUpdate(doc, u);
    expect(p.countUpdates('abcdefghijkl')).toBe(5);
    Y.applyUpdate(doc, client.updates[5]!);
    expect(p.countUpdates('abcdefghijkl')).toBe(1);
    expect(replay(p, 'abcdefghijkl')).toBe('012345');
  });

  it('a failed compaction is logged and serving continues', () => {
    const logs: string[] = [];
    const p = openDb({
      compactAfterDelete: () => {
        throw new Error('disk on fire');
      },
    });
    p.createDocument('abcdefghijkl');
    const { doc } = bind(p, 'abcdefghijkl', { compactThreshold: 2, log: (m) => logs.push(m) });
    const client = clientEdits((t) => {
      for (let i = 0; i < 4; i++) t.insert(t.length, String(i));
    });
    for (const u of client.updates) Y.applyUpdate(doc, u);
    expect(logs.some((l) => l.includes('compaction failed'))).toBe(true);
    expect(p.countUpdates('abcdefghijkl')).toBe(4);
    expect(replay(p, 'abcdefghijkl')).toBe('0123');
  });

  it('append failure is fail-stop: logs FATAL and exits with code 1', () => {
    const logs: string[] = [];
    const exits: number[] = [];
    let appends = 0;
    const p = openDb({
      beforeAppend: () => {
        if (++appends > 1) throw new Error('ENOSPC');
      },
    });
    p.createDocument('abcdefghijkl');
    const { doc } = bind(p, 'abcdefghijkl', {
      log: (m) => logs.push(m),
      exit: ((code: number) => {
        exits.push(code);
      }) as (code: number) => never,
    });
    const client = clientEdits((t) => {
      t.insert(0, 'a');
      t.insert(1, 'b');
    });
    Y.applyUpdate(doc, client.updates[0]!);
    expect(exits).toEqual([]);
    Y.applyUpdate(doc, client.updates[1]!);
    expect(exits).toEqual([1]);
    expect(logs.some((l) => l.startsWith('FATAL persistence: append failed doc=abcdefghijkl'))).toBe(true);
  });
});
