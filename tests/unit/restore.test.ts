// Restore (DESIGN.md 7.3): replacing the document with an old version is one ordinary edit.
import { beforeEach, describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { restoreText } from '../../client/src/lib/restore'
import { readHistory } from '../../server/src/history'
import { CONTENT, createDoc, DocStore, initDataDir } from '../../server/src/persistence'
import { tmpDataDir } from '../helpers'

describe('restoreText', () => {
  test('replaces the whole text in a single update', () => {
    const doc = new Y.Doc()
    const text = doc.getText(CONTENT)
    text.insert(0, 'current text')
    const updates: Uint8Array[] = []
    doc.on('update', (update: Uint8Array) => updates.push(update))

    expect(restoreText(text, 'old')).toBe(true)
    expect(text.toString()).toBe('old')
    expect(updates).toHaveLength(1)
  })

  test('does nothing when the text is already equal', () => {
    const doc = new Y.Doc()
    const text = doc.getText(CONTENT)
    text.insert(0, 'same')
    const updates: Uint8Array[] = []
    doc.on('update', (update: Uint8Array) => updates.push(update))

    expect(restoreText(text, 'same')).toBe(false)
    expect(updates).toHaveLength(0)
  })

  test('restoring to an empty document works', () => {
    const doc = new Y.Doc()
    const text = doc.getText(CONTENT)
    text.insert(0, 'something')
    expect(restoreText(text, '')).toBe(true)
    expect(text.toString()).toBe('')
  })
})

describe('restore through the log', () => {
  const ID = 'restDOC123_-'
  let dataDir: string

  beforeEach(() => {
    dataDir = tmpDataDir()
    initDataDir(dataDir)
    createDoc(dataDir, ID)
  })

  test('is appended as one new record, and the history before it is kept', () => {
    const doc = new Y.Doc()
    const store = DocStore.open(dataDir, ID, doc)
    doc.on('update', (update: Uint8Array) => store.append(update))
    const text = doc.getText(CONTENT)
    text.insert(0, 'v1')
    text.insert(2, ' then v2')

    restoreText(text, readHistory(dataDir, ID, 1).text)
    store.close()

    expect(readHistory(dataDir, ID)).toMatchObject({ records: 3, text: 'v1' })
    expect(readHistory(dataDir, ID, 2).text).toBe('v1 then v2')
    expect(readHistory(dataDir, ID, 1).text).toBe('v1')
  })
})
