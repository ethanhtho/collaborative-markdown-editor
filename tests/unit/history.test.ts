// History view (DESIGN.md 7.3): replaying a prefix of the current log, read-only.
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'
import * as Y from 'yjs'
import { readHistory } from '../../server/src/history'
import { CONTENT, createDoc, docDir, DocStore, initDataDir } from '../../server/src/persistence'
import { logFiles, tmpDataDir } from '../helpers'

const ID = 'histDOC123_-'
let dataDir: string

beforeEach(() => {
  dataDir = tmpDataDir()
  initDataDir(dataDir)
  createDoc(dataDir, ID)
})

/** Opens the document and appends every local edit: one record per transaction. */
function open() {
  const doc = new Y.Doc()
  const store = DocStore.open(dataDir, ID, doc)
  doc.on('update', (update: Uint8Array) => store.append(update))
  return { store, text: doc.getText(CONTENT) }
}

const textAt = (upTo?: number) => readHistory(dataDir, ID, upTo).text

describe('history', () => {
  test('a new document has no records', () => {
    expect(readHistory(dataDir, ID)).toEqual({ generation: 0, records: 0, upTo: 0, text: '' })
  })

  test('each prefix of the log replays to the text at that point, deletes included', () => {
    const { store, text } = open()
    text.insert(0, 'a')
    text.insert(1, 'b')
    text.insert(2, 'c')
    text.delete(0, 1)
    store.close()

    expect([0, 1, 2, 3, 4].map((n) => textAt(n))).toEqual(['', 'a', 'ab', 'abc', 'bc'])
    expect(readHistory(dataDir, ID)).toEqual({ generation: 0, records: 4, upTo: 4, text: 'bc' })
    expect(readHistory(dataDir, ID, 99)).toMatchObject({ records: 4, upTo: 4, text: 'bc' })
  })

  test('after compaction, record 1 is a snapshot of everything before it', () => {
    const { store, text } = open()
    text.insert(0, 'a')
    text.insert(1, 'b')
    store.compact()
    text.insert(2, 'c')
    store.close()

    expect(logFiles(dataDir, ID)).toEqual(['log.1'])
    expect(readHistory(dataDir, ID)).toMatchObject({ generation: 1, records: 2, text: 'abc' })
    expect(textAt(1)).toBe('ab')
  })

  test('never modifies the log, even when it has a torn tail', () => {
    const { store, text } = open()
    text.insert(0, 'a')
    store.close()
    const log = path.join(docDir(dataDir, ID), 'log.0')
    fs.appendFileSync(log, Buffer.from([1, 2, 3])) // an incomplete header: a torn append
    const before = fs.readFileSync(log)

    expect(readHistory(dataDir, ID)).toMatchObject({ records: 1, text: 'a' })
    expect(fs.readFileSync(log)).toEqual(before)
  })
})
