import * as Y from 'yjs';
import type { Persistence } from './persistence.js';

/** Transaction origin for replayed updates; the persistence listener skips these (DESIGN §6.2/§6.3). */
export const LOAD_ORIGIN = Symbol('load');

export interface RoomPersistenceOptions {
  persistence: Persistence;
  compactThreshold: number;
  /** Injected so tests can observe fail-stop without killing the runner. */
  exit?: (code: number) => never;
  log?: (msg: string) => void;
}

/**
 * The persistence adapter handed to `@y/websocket-server`'s `setPersistence`.
 *
 * Invariant: `bindState` is fully synchronous. `setupWSConnection` does not await it and
 * sends sync step 1 right after `getYDoc` returns, so the doc must be fully loaded by then.
 */
export function createRoomPersistence(opts: RoomPersistenceOptions) {
  const { persistence, compactThreshold } = opts;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const log = opts.log ?? ((msg: string) => console.error(msg));
  /** Rows in the log per loaded room (DESIGN §6.4: in-memory counter, not COUNT(*) per keystroke). */
  const rowCounts = new Map<string, number>();
  let closed = false;

  function tryCompact(docName: string, doc: Y.Doc): void {
    try {
      persistence.compact(docName, doc);
      rowCounts.set(docName, 1);
    } catch (err) {
      // Rolled back: storage still matches memory. Log, keep serving, retry on next trigger.
      log(`compaction failed doc=${docName}: ${String(err)}`);
    }
  }

  return {
    provider: null,

    bindState(docName: string, doc: Y.Doc): void {
      // 1–2. Replay the log into the fresh doc.
      const rows = persistence.loadUpdates(docName);
      Y.transact(
        doc,
        () => {
          for (const row of rows) Y.applyUpdate(doc, row, LOAD_ORIGIN);
        },
        LOAD_ORIGIN,
      );
      rowCounts.set(docName, rows.length);

      // 3. Only now register the write path, so replayed rows are never re-appended.
      doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === LOAD_ORIGIN) return;
        try {
          persistence.appendUpdate(docName, update);
        } catch (err) {
          // Fail-stop (DESIGN §6.2). Must exit here: the server utils catch and swallow
          // exceptions thrown from message handling, which would leave memory ahead of disk.
          log(`FATAL persistence: append failed doc=${docName}: ${String(err)}`);
          exit(1);
          return;
        }
        const n = (rowCounts.get(docName) ?? 0) + 1;
        rowCounts.set(docName, n);
        if (n > compactThreshold) tryCompact(docName, doc);
      });
    },

    /** Called when the last connection leaves the room, just before the doc is unloaded. */
    async writeState(docName: string, doc: Y.Doc): Promise<void> {
      if (!closed && (rowCounts.get(docName) ?? 0) > compactThreshold) tryCompact(docName, doc);
      rowCounts.delete(docName);
    },

    /** Stop touching the DB (graceful shutdown). */
    close(): void {
      closed = true;
    },
  };
}
