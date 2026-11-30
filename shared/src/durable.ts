// Durable acknowledgments (DESIGN.md 6.4). Shared by the client, the server, and the tests.
import * as Y from 'yjs'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

/** Custom y-websocket message type. y-websocket itself uses 0-3. */
export const MSG_DURABLE = 100

/** Full wire message: the server's snapshot (state vector + delete set), taken after an fsync. */
export function encodeDurableAck(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MSG_DURABLE)
  encoding.writeVarUint8Array(encoder, Y.encodeSnapshot(Y.snapshot(doc)))
  return encoding.toUint8Array(encoder)
}

/** Reads the payload. The decoder must already be past the message type. */
export function decodeDurableAck(decoder: decoding.Decoder): Y.Snapshot {
  return Y.decodeSnapshot(decoding.readVarUint8Array(decoder))
}

interface Range {
  clock: number
  len: number
}

/** True iff every range in `local` lies inside the union of the ranges in `durable`. */
function rangesContained(local: Range[], durable: Range[] | undefined): boolean {
  if (local.length === 0) return true
  if (durable === undefined) return false
  const sorted = [...durable].sort((a, b) => a.clock - b.clock)
  for (const range of local) {
    const end = range.clock + range.len
    let pos = range.clock
    for (const d of sorted) {
      if (d.clock > pos) break // gap at `pos`: nothing later can cover it
      pos = Math.max(pos, d.clock + d.len)
      if (pos >= end) break
    }
    if (pos < end) return false
  }
  return true
}

/**
 * True iff `durable` contains everything in `local`: every insert (state vector) and every
 * delete (delete set). A delete does not advance any clock, so the state vector alone is not enough.
 */
export function covers(durable: Y.Snapshot, local: Y.Snapshot): boolean {
  for (const [client, clock] of local.sv) {
    if ((durable.sv.get(client) ?? 0) < clock) return false
  }
  for (const [client, ranges] of local.ds.clients) {
    if (!rangesContained(ranges, durable.ds.clients.get(client))) return false
  }
  return true
}

/** The part of WebsocketProvider this module needs. */
export interface DurableProvider {
  messageHandlers: Array<(...args: any[]) => void>
}

export interface DurabilityTracker {
  /** True iff the latest durable ack covers the doc's current state. */
  isSaved(): boolean
  /** The most recent snapshot the server reported as on disk. */
  latestDurable(): Y.Snapshot | null
  /** The most recent local snapshot that was covered by an ack ("acknowledged", 6.4). */
  lastAcked(): Y.Snapshot | null
  destroy(): void
}

/**
 * Installs the durable-ack handler on `provider` and tracks whether `ydoc` is saved.
 * `onChange` fires whenever the saved flag flips.
 */
export function trackDurability(
  provider: DurableProvider,
  ydoc: Y.Doc,
  onChange?: (saved: boolean) => void
): DurabilityTracker {
  let durable: Y.Snapshot | null = null
  let acked: Y.Snapshot | null = null
  let saved = false

  const recompute = () => {
    const local = Y.snapshot(ydoc)
    const now = durable !== null && covers(durable, local)
    if (now) acked = local
    if (now !== saved) {
      saved = now
      onChange?.(saved)
    }
  }

  provider.messageHandlers[MSG_DURABLE] = (_encoder: encoding.Encoder, decoder: decoding.Decoder) => {
    durable = decodeDurableAck(decoder)
    recompute()
  }
  ydoc.on('update', recompute)

  return {
    isSaved: () => saved,
    latestDurable: () => durable,
    lastAcked: () => acked,
    destroy: () => {
      ydoc.off('update', recompute)
      delete provider.messageHandlers[MSG_DURABLE]
    }
  }
}
