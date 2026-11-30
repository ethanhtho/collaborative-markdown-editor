import * as decoding from 'lib0/decoding'
import { describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { covers, decodeDurableAck, encodeDurableAck, MSG_DURABLE, trackDurability } from '../../shared/src/durable'

function docWith(content: string, clientID = 1): Y.Doc {
  const doc = new Y.Doc()
  doc.clientID = clientID
  doc.getText('content').insert(0, content)
  return doc
}

function clone(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}

describe('covers', () => {
  test('true for equal snapshots, and for two empty docs', () => {
    const doc = docWith('hello')
    expect(covers(Y.snapshot(doc), Y.snapshot(doc))).toBe(true)
    expect(covers(Y.snapshot(clone(doc)), Y.snapshot(doc))).toBe(true)
    expect(covers(Y.snapshot(new Y.Doc()), Y.snapshot(new Y.Doc()))).toBe(true)
  })

  test('false when the local side has a newer insert', () => {
    const local = docWith('hello')
    const durable = Y.snapshot(clone(local))
    local.getText('content').insert(5, '!')
    expect(covers(durable, Y.snapshot(local))).toBe(false)
    expect(covers(Y.snapshot(local), durable)).toBe(true) // the other direction still holds
  })

  test('false when the local side has an insert from a client the durable side never saw', () => {
    const local = docWith('hello', 1)
    const durable = Y.snapshot(clone(local))
    const other = docWith('other', 2)
    Y.applyUpdate(local, Y.encodeStateAsUpdate(other))
    expect(covers(durable, Y.snapshot(local))).toBe(false)
  })

  test('false when the local side has a delete the durable side lacks (state vector unchanged)', () => {
    const local = docWith('hello')
    const durable = Y.snapshot(clone(local))
    const svBefore = Y.encodeStateVector(local)
    local.getText('content').delete(1, 2)

    expect(Y.encodeStateVector(local)).toEqual(svBefore) // a delete-only edit
    expect(covers(durable, Y.snapshot(local))).toBe(false)
    expect(covers(Y.snapshot(clone(local)), Y.snapshot(local))).toBe(true)
  })

  test('false when the durable side has only part of a deleted range', () => {
    const server = docWith('abcdefgh')
    const local = clone(server)
    server.getText('content').delete(2, 2) // durable deletes "cd"
    local.getText('content').delete(2, 4) // local deletes "cdef"
    expect(covers(Y.snapshot(server), Y.snapshot(local))).toBe(false)
    expect(covers(Y.snapshot(local), Y.snapshot(server))).toBe(true)
  })

  test('adjacent durable ranges together cover a local range', () => {
    const local = docWith('abcdefgh')
    local.getText('content').delete(2, 4)
    const durable = Y.snapshot(local)
    // Same deletes, but split in two unmerged, unsorted ranges.
    const [client, ranges] = [...durable.ds.clients.entries()][0]
    const { clock } = ranges[0]
    durable.ds.clients.set(client, [
      { clock: clock + 2, len: 2 },
      { clock, len: 2 }
    ] as typeof ranges)
    expect(covers(durable, Y.snapshot(local))).toBe(true)
  })
})

describe('ack message', () => {
  test('encodes MSG_DURABLE followed by the snapshot', () => {
    const doc = docWith('hello')
    doc.getText('content').delete(0, 1)
    const decoder = decoding.createDecoder(encodeDurableAck(doc))
    expect(decoding.readVarUint(decoder)).toBe(MSG_DURABLE)
    expect(MSG_DURABLE).toBe(100)
    const snapshot = decodeDurableAck(decoder)
    expect(Y.equalSnapshots(snapshot, Y.snapshot(doc))).toBe(true)
  })
})

describe('trackDurability', () => {
  function setup() {
    const provider = { messageHandlers: [] as Array<(...args: any[]) => void> }
    const local = new Y.Doc()
    const changes: boolean[] = []
    const tracker = trackDurability(provider, local, (saved) => changes.push(saved))
    const ackFrom = (server: Y.Doc) => {
      const decoder = decoding.createDecoder(encodeDurableAck(server))
      decoding.readVarUint(decoder) // the provider reads the type before calling the handler
      provider.messageHandlers[MSG_DURABLE](null, decoder)
    }
    return { provider, local, changes, tracker, ackFrom }
  }

  test('unsaved until an ack arrives, then follows edits and acks', () => {
    const { local, changes, tracker, ackFrom } = setup()
    expect(tracker.isSaved()).toBe(false)
    expect(tracker.lastAcked()).toBeNull()

    ackFrom(new Y.Doc()) // on-connect ack, nothing new on either side
    expect(tracker.isSaved()).toBe(true)

    local.getText('content').insert(0, 'hi')
    expect(tracker.isSaved()).toBe(false)
    const ackedBefore = tracker.lastAcked()!
    expect(ackedBefore.sv.size).toBe(0) // still the pre-edit snapshot

    ackFrom(clone(local))
    expect(tracker.isSaved()).toBe(true)
    expect(Y.equalSnapshots(tracker.lastAcked()!, Y.snapshot(local))).toBe(true)

    local.getText('content').delete(0, 1) // delete-only
    expect(tracker.isSaved()).toBe(false)
    ackFrom(clone(local))
    expect(tracker.isSaved()).toBe(true)
    expect(changes).toEqual([true, false, true, false, true])
  })

  test('destroy removes the handler and the listener', () => {
    const { provider, local, changes, tracker } = setup()
    tracker.destroy()
    expect(provider.messageHandlers[MSG_DURABLE]).toBeUndefined()
    local.getText('content').insert(0, 'x')
    expect(changes).toEqual([])
  })
})
