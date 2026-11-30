import { describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { FatalPersistenceError, LOAD_ORIGIN } from '../../server/src/persistence'
import { attachPersistence, type UpdateStore } from '../../server/src/rooms'

function setup(store: UpdateStore) {
  const events: string[] = []
  const doc = new Y.Doc()
  const detach = attachPersistence('docdocdocdoc', doc, store, {
    sendAck: () => events.push('ack'),
    exit: (code) => events.push(`exit ${code}`),
    logError: (line) => events.push(line)
  })
  return { doc, events, detach }
}

describe('persistence update listener', () => {
  test('append, then the compaction check, then ack', () => {
    const events: string[] = []
    const doc = new Y.Doc()
    attachPersistence(
      'docdocdocdoc',
      doc,
      {
        append: () => void events.push('append'),
        compactIfNeeded: () => {
          events.push('compact?')
          return false
        }
      },
      { sendAck: () => events.push('ack'), exit: () => events.push('exit'), logError: () => events.push('error') }
    )
    doc.getText('content').insert(0, 'x')
    expect(events).toEqual(['append', 'compact?', 'ack'])
  })

  test('a failed append logs FATAL, sends no ack, and exits with code 1', () => {
    const { doc, events } = setup({
      append: () => {
        throw new Error('ENOSPC: no space left on device')
      },
      compactIfNeeded: () => {
        throw new Error('must not be reached')
      }
    })
    doc.getText('content').insert(0, 'x')
    expect(events).toEqual(['FATAL persistence: append failed doc=docdocdocdoc: ENOSPC: no space left on device', 'exit 1'])
  })

  test('a fatal compaction error exits with code 1 and sends no ack', () => {
    const { doc, events } = setup({
      append: () => {},
      compactIfNeeded: () => {
        throw new FatalPersistenceError('directory fsync failed')
      }
    })
    doc.getText('content').insert(0, 'x')
    expect(events).toEqual(['FATAL persistence: compaction failed doc=docdocdocdoc: directory fsync failed', 'exit 1'])
  })

  test('replayed updates (LOAD_ORIGIN) are not appended or acked', () => {
    let appends = 0
    const { doc, events, detach } = setup({ append: () => void appends++, compactIfNeeded: () => false })
    const source = new Y.Doc()
    source.getText('content').insert(0, 'from disk')

    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), LOAD_ORIGIN)
    expect(doc.getText('content').toString()).toBe('from disk')
    expect(appends).toBe(0)
    expect(events).toEqual([])

    doc.getText('content').insert(0, 'live ')
    expect(appends).toBe(1)
    detach()
    doc.getText('content').insert(0, 'ignored ')
    expect(appends).toBe(1)
  })
})
