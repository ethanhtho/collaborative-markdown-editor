import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import * as Y from 'yjs'
import { encodeRecord, realIo, type LogIo } from '../../server/src/log'
import {
  CONTENT,
  createDoc,
  docDir,
  DocStore,
  initDataDir,
  loadDocFromDisk,
  parseFault,
  readDocFromDisk,
  readMeta,
  type StoreOptions
} from '../../server/src/persistence'
import { attachPersistence } from '../../server/src/rooms'
import { logFiles, tmpDataDir } from '../helpers'

const ID = 'abcDEF123_-x'
let dataDir: string
let dir: string

beforeEach(() => {
  dataDir = tmpDataDir()
  initDataDir(dataDir)
  createDoc(dataDir, ID, 1234)
  dir = docDir(dataDir, ID)
})
afterEach(() => vi.restoreAllMocks())

/** Opens the document the way a room does: load, then register the real update listener. */
function openRoom(opts: StoreOptions = {}) {
  const doc = new Y.Doc()
  const store = DocStore.open(dataDir, ID, doc, opts)
  const detach = attachPersistence(ID, doc, store, {
    sendAck: () => {},
    exit: (code) => {
      throw new Error(`unexpected exit(${code})`)
    },
    logError: (line) => {
      throw new Error(line)
    }
  })
  return {
    doc,
    store,
    text: doc.getText(CONTENT),
    unload: () => {
      detach()
      store.compactIfNeeded()
      store.close()
    }
  }
}

const logSize = (name: string) => fs.statSync(path.join(dir, name)).size

describe('create', () => {
  test('writes meta.json and an empty log.0', () => {
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))).toEqual({ id: ID, createdAt: 1234 })
    expect(fs.readdirSync(dir).sort()).toEqual(['log.0', 'meta.json'])
    expect(logSize('log.0')).toBe(0)
    expect(readMeta(dataDir, ID)).toEqual({ id: ID, createdAt: 1234 })
    expect(readDocFromDisk(dataDir, ID)).toBe('')
  })

  test('an unknown id has no meta', () => {
    expect(readMeta(dataDir, 'zzzzzzzzzzzz')).toBeNull()
  })

  test('startup removes a half-created directory (no meta.json)', () => {
    const half = docDir(dataDir, 'halfhalfhalf')
    fs.mkdirSync(half)
    fs.writeFileSync(path.join(half, 'log.0'), '')
    initDataDir(dataDir)
    expect(fs.existsSync(half)).toBe(false)
    expect(fs.existsSync(dir)).toBe(true)
  })
})

describe('load', () => {
  test('replays the log to the right text', () => {
    const room = openRoom()
    room.text.insert(0, 'hello')
    room.text.insert(5, ' world')
    room.text.delete(0, 1)
    room.text.insert(0, 'H')
    room.unload()

    expect(readDocFromDisk(dataDir, ID)).toBe('Hello world')
    const again = openRoom()
    expect(again.text.toString()).toBe('Hello world')
    expect(again.store.recordCount).toBe(4)
    again.unload()
  })

  test('loading does not append records', () => {
    const room = openRoom()
    room.text.insert(0, 'some text')
    room.text.insert(0, 'more ')
    room.unload()
    const size = logSize('log.0')

    for (let i = 0; i < 3; i++) openRoom().unload()
    expect(logSize('log.0')).toBe(size)
    expect(logFiles(dataDir, ID)).toEqual(['log.0'])
  })

  test('a leftover .tmp is deleted', () => {
    const room = openRoom()
    room.text.insert(0, 'kept')
    room.unload()
    fs.writeFileSync(path.join(dir, 'log.1.tmp'), encodeRecord(Buffer.from('garbage')))

    const again = openRoom()
    expect(again.text.toString()).toBe('kept')
    expect(logFiles(dataDir, ID)).toEqual(['log.0'])
    again.unload()
  })

  test('with two log generations the highest wins and the other is deleted', () => {
    const old = openRoom()
    old.text.insert(0, 'old')
    old.unload()
    const newer = new Y.Doc()
    newer.getText(CONTENT).insert(0, 'new')
    fs.writeFileSync(path.join(dir, 'log.7'), encodeRecord(Y.encodeStateAsUpdate(newer)))

    expect(readDocFromDisk(dataDir, ID)).toBe('new')
    const room = openRoom()
    expect(room.text.toString()).toBe('new')
    expect(room.store.generation).toBe(7)
    expect(logFiles(dataDir, ID)).toEqual(['log.7'])
    room.unload()
  })

  test('a torn tail is truncated and the rest is loaded', () => {
    const room = openRoom()
    room.text.insert(0, 'good')
    room.unload()
    const size = logSize('log.0')
    fs.appendFileSync(path.join(dir, 'log.0'), encodeRecord(Buffer.from('never finished')).subarray(0, 11))

    expect(readDocFromDisk(dataDir, ID)).toBe('good') // read-only: must not truncate
    expect(logSize('log.0')).toBe(size + 11)
    const again = openRoom()
    expect(again.text.toString()).toBe('good')
    expect(logSize('log.0')).toBe(size)
    again.unload()
  })

  test('a corrupt record refuses to load and leaves the file alone', () => {
    const room = openRoom()
    room.text.insert(0, 'first')
    room.text.insert(5, ' second')
    room.unload()
    const file = path.join(dir, 'log.0')
    const image = fs.readFileSync(file)
    image[9] ^= 0xff // inside the first record's payload
    fs.writeFileSync(file, image)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => DocStore.open(dataDir, ID, new Y.Doc())).toThrow(/corrupt record/)
    expect(() => readDocFromDisk(dataDir, ID)).toThrow(/corrupt record/)
    expect(errors).toHaveBeenCalledWith(`ERROR persistence: corrupt record doc=${ID} offset=0`)
    expect(fs.readFileSync(file)).toEqual(image)
  })
})

describe('compaction', () => {
  test('leaves identical text and a single log.<gen+1>', () => {
    const room = openRoom({ compactThreshold: 5 })
    for (let i = 0; i < 6; i++) room.text.insert(room.text.length, `line ${i}\n`)
    const expected = room.text.toString()

    // The sixth append pushed the counter over the threshold.
    expect(logFiles(dataDir, ID)).toEqual(['log.1'])
    expect(room.store.recordCount).toBe(1)
    expect(readDocFromDisk(dataDir, ID)).toBe(expected)

    // Appends after compaction land in the new log.
    room.text.insert(0, 'after\n')
    room.text.delete(6, 7)
    expect(room.store.recordCount).toBe(3)
    room.unload()
    expect(readDocFromDisk(dataDir, ID)).toBe(room.text.toString())
    expect(Y.encodeSnapshot(Y.snapshot(loadDocFromDisk(dataDir, ID)))).toEqual(Y.encodeSnapshot(Y.snapshot(room.doc)))
  })

  test('runs on unload when the counter is over the threshold', () => {
    const big = openRoom() // default threshold: no compaction while editing
    for (let i = 0; i < 8; i++) big.text.insert(0, 'x')
    big.unload()
    expect(logFiles(dataDir, ID)).toEqual(['log.0'])

    const room = openRoom({ compactThreshold: 5 })
    expect(room.store.recordCount).toBe(8)
    room.unload()
    expect(logFiles(dataDir, ID)).toEqual(['log.1'])
    expect(readDocFromDisk(dataDir, ID)).toBe('xxxxxxxx')
  })

  test('a failure in step 2 is logged, keeps the old log current, and serving continues', () => {
    let failWrites = false
    const io: LogIo = {
      writeSync: (fd, buf, offset, length) => {
        if (failWrites) throw new Error('ENOSPC: injected')
        return realIo.writeSync(fd, buf, offset, length)
      },
      fdatasyncSync: realIo.fdatasyncSync
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const room = openRoom({ io })
    room.text.insert(0, 'before')

    failWrites = true
    expect(room.store.compact()).toBe(false)
    failWrites = false

    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`ERROR persistence: compaction failed doc=${ID}`))
    expect(logFiles(dataDir, ID)).toEqual(['log.0'])
    room.text.insert(6, ' and after') // no exit, appends still work
    expect(readDocFromDisk(dataDir, ID)).toBe('before and after')

    expect(room.store.compact()).toBe(true) // the retry succeeds
    expect(logFiles(dataDir, ID)).toEqual(['log.1'])
    expect(readDocFromDisk(dataDir, ID)).toBe('before and after')
    room.unload()
  })
})

describe('TEST_FAULT parsing', () => {
  test('accepts the documented values and rejects others', () => {
    expect(parseFault('append-fail-after:3')).toEqual({ appendFailAfter: 3, appends: 0 })
    expect(parseFault('torn-append-after:0')).toEqual({ tornAppendAfter: 0, appends: 0 })
    expect(parseFault('crash-in-compaction:before-rename')).toEqual({ crashInCompaction: 'before-rename', appends: 0 })
    expect(parseFault('crash-in-compaction:after-rename')).toEqual({ crashInCompaction: 'after-rename', appends: 0 })
    expect(() => parseFault('crash-in-compaction:sometime')).toThrow()
    expect(() => parseFault('append-fail-after:x')).toThrow()
  })

  test('append-fail-after:N makes the N+1th append throw', () => {
    const doc = new Y.Doc()
    const store = DocStore.open(dataDir, ID, doc, { faults: parseFault('append-fail-after:2') })
    store.append(Buffer.from('1'))
    store.append(Buffer.from('2'))
    expect(() => store.append(Buffer.from('3'))).toThrow(/append-fail-after/)
    store.close()
  })
})
