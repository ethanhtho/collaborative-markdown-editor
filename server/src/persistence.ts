import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as Y from 'yjs';

/** DESIGN §6: SQLite append-only update log with transactional compaction. */

export interface DocumentRow {
  id: string;
  createdAt: number;
}

export interface PersistenceHooks {
  /** Called on each append before the INSERT; throwing simulates a failed write. Test-only. */
  beforeAppend?: () => void;
  /** Called inside the compaction transaction after DELETE, before INSERT/COMMIT. Test-only. */
  compactAfterDelete?: () => void;
}

export class Persistence {
  private readonly db: Database.Database;
  private readonly stmts;

  constructor(dbPath: string, private readonly hooks: PersistenceHooks = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        id          TEXT PRIMARY KEY,
        created_at  INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS updates (
        seq     INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id  TEXT NOT NULL REFERENCES documents(id),
        data    BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_updates_doc ON updates(doc_id, seq);
    `);
    this.stmts = {
      insertDoc: this.db.prepare('INSERT INTO documents (id, created_at) VALUES (?, ?)'),
      getDoc: this.db.prepare('SELECT id, created_at AS createdAt FROM documents WHERE id = ?'),
      append: this.db.prepare('INSERT INTO updates (doc_id, data) VALUES (?, ?)'),
      load: this.db.prepare('SELECT data FROM updates WHERE doc_id = ? ORDER BY seq'),
      count: this.db.prepare('SELECT COUNT(*) AS n FROM updates WHERE doc_id = ?'),
      maxSeq: this.db.prepare('SELECT MAX(seq) AS m FROM updates WHERE doc_id = ?'),
      deleteUpTo: this.db.prepare('DELETE FROM updates WHERE doc_id = ? AND seq <= ?'),
    };
  }

  createDocument(id: string, createdAt = Date.now()): DocumentRow {
    this.stmts.insertDoc.run(id, createdAt);
    return { id, createdAt };
  }

  getDocument(id: string): DocumentRow | undefined {
    return this.stmts.getDoc.get(id) as DocumentRow | undefined;
  }

  /** One synchronous INSERT; with synchronous=FULL the update is durable once this returns. */
  appendUpdate(docId: string, update: Uint8Array): void {
    this.hooks.beforeAppend?.();
    this.stmts.append.run(docId, Buffer.from(update));
  }

  loadUpdates(docId: string): Uint8Array[] {
    return (this.stmts.load.all(docId) as { data: Buffer }[]).map(
      (r) => new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength),
    );
  }

  countUpdates(docId: string): number {
    return (this.stmts.count.get(docId) as { n: number }).n;
  }

  /**
   * DESIGN §6.4: replace all rows up to the current max seq with one snapshot row,
   * in a single transaction. A crash or throw mid-way rolls back to the old rows.
   */
  compact(docId: string, doc: Y.Doc): void {
    this.db.transaction(() => {
      const snapshot = Y.encodeStateAsUpdate(doc);
      const { m: maxSeq } = this.stmts.maxSeq.get(docId) as { m: number | null };
      if (maxSeq === null) return;
      this.stmts.deleteUpTo.run(docId, maxSeq);
      this.hooks.compactAfterDelete?.();
      this.stmts.append.run(docId, Buffer.from(snapshot));
    })();
  }

  close(): void {
    if (this.db.open) this.db.close();
  }
}
