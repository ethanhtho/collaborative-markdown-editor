// Rooms: one in-memory Y.Doc per open document, wired to its DocStore (DESIGN.md 3, 6.2-6.4).
// @y/websocket-server owns the doc map, the sync protocol, and the broadcast; this file adds
// load-on-open, append-then-ack, compaction triggers, and unload.
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type * as Y from 'yjs'
import type { WebSocket } from 'ws'
import { docs, setPersistence, setupWSConnection, type WSSharedDoc } from '@y/websocket-server/utils'
import { encodeDurableAck } from '../../shared/src/durable'
import { DocStore, errorText, FatalPersistenceError, LOAD_ORIGIN, type StoreOptions } from './persistence'

const WS_OPEN = 1

/** What the update listener needs from storage. DocStore implements it; tests stub it. */
export interface UpdateStore {
  append(update: Uint8Array): void
  compactIfNeeded(): boolean
}

export interface ListenerDeps {
  /** Sends a durable ack to every connection in the room. */
  sendAck(): void
  exit(code: number): void
  logError(line: string): void
}

/** Fail-stop: one line on stderr, then exit. Written synchronously so it survives the exit. */
function fatalLog(line: string): void {
  fs.writeSync(2, line + '\n')
}

/**
 * Registers the persistence listener (6.2): append, then maybe compact, then ack.
 * If append throws, memory is ahead of disk: log FATAL, send no ack, exit 1.
 * Returns a function that removes the listener.
 */
export function attachPersistence(docId: string, doc: Y.Doc, store: UpdateStore, deps: ListenerDeps): () => void {
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === LOAD_ORIGIN) return
    try {
      store.append(update)
    } catch (err) {
      deps.logError(`FATAL persistence: append failed doc=${docId}: ${errorText(err)}`)
      deps.exit(1)
      return
    }
    // Compact before acking, so a client that holds the ack never sees a half-done compaction.
    // The update is already durable either way.
    try {
      store.compactIfNeeded()
    } catch (err) {
      deps.logError(`FATAL persistence: compaction failed doc=${docId}: ${errorText(err)}`)
      deps.exit(1)
      return
    }
    deps.sendAck()
  }
  doc.on('update', onUpdate)
  return () => doc.off('update', onUpdate)
}

/** Sends the doc's current snapshot as a durable ack. Call only when memory equals disk. */
export function sendDurableAck(doc: WSSharedDoc, conns: Iterable<WebSocket> = doc.conns.keys()): void {
  const message = encodeDurableAck(doc)
  for (const conn of conns) {
    if (conn.readyState !== WS_OPEN) continue
    try {
      conn.send(message)
    } catch {
      // A dying socket: its close handler cleans up, and the client resyncs on reconnect.
    }
  }
}

export interface RoomsOptions extends StoreOptions {
  dataDir: string
  exit?: (code: number) => void
}

export class Rooms {
  private readonly open = new Map<WSSharedDoc, { store: DocStore; detach: () => void }>()

  constructor(private readonly opts: RoomsOptions) {
    setPersistence({
      provider: null,
      bindState: (docId, doc) => this.load(docId, doc),
      writeState: (docId, doc) => {
        this.unload(docId, doc)
        return Promise.resolve()
      }
    })
  }

  /**
   * Runs inside setupWSConnection, before it sends sync step 1. Synchronous, so the doc is fully
   * loaded and the listener is registered before any sync message is served (6.3 step 7).
   */
  private load(docId: string, doc: WSSharedDoc): void {
    let store: DocStore
    try {
      store = DocStore.open(this.opts.dataDir, docId, doc, this.opts)
    } catch (err) {
      doc.destroy()
      throw err
    }
    const detach = attachPersistence(docId, doc, store, {
      sendAck: () => sendDurableAck(doc),
      exit: this.opts.exit ?? ((code) => process.exit(code)),
      logError: fatalLog
    })
    this.open.set(doc, { store, detach })
  }

  /** Last client left. Everything is already on disk; compact if due and close the fd. */
  private unload(docId: string, doc: WSSharedDoc): void {
    const room = this.open.get(doc)
    if (!room) return
    this.open.delete(doc)
    room.detach()
    try {
      room.store.compactIfNeeded()
    } catch (err) {
      if (!(err instanceof FatalPersistenceError)) throw err
      fatalLog(`FATAL persistence: compaction failed doc=${docId}: ${errorText(err)}`)
      ;(this.opts.exit ?? ((code) => process.exit(code)))(1)
    }
    room.store.close()
  }

  /** `docId` must already be validated and known to exist. */
  handleConnection(ws: WebSocket, req: IncomingMessage, docId: string): void {
    ws.on('error', () => {}) // a protocol error closes the socket; it must not crash the server
    try {
      setupWSConnection(ws, req, { docName: docId })
    } catch (err) {
      console.error(`ERROR persistence: cannot open doc=${docId}: ${errorText(err)}`)
      ws.close(1011, 'cannot open document')
      return
    }
    // Memory equals disk here, so a client with nothing new to send still learns it is saved.
    const doc = docs.get(docId)
    if (doc) sendDurableAck(doc, [ws])
  }

  /** Clean shutdown: every append is already synced, so just stop listening and close fds. */
  closeAll(): void {
    for (const room of this.open.values()) {
      room.detach()
      room.store.close()
    }
    this.open.clear()
  }
}
