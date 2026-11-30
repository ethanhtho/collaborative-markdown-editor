import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'
import {
  appendRecord,
  CorruptLogError,
  encodeRecord,
  HEADER_SIZE,
  MAX_RECORD,
  readLog,
  recoverLog,
  scanBuffer,
  writeFully,
  type LogIo
} from '../../server/src/log'
import { tmpDataDir } from '../helpers'

const text = (s: string) => Buffer.from(s, 'utf8')
const strings = (records: Uint8Array[]) => records.map((r) => Buffer.from(r).toString('utf8'))

let file: string
beforeEach(() => {
  file = path.join(tmpDataDir(), 'log.0')
})

function writeLog(...payloads: string[]): Buffer {
  const image = Buffer.concat(payloads.map((p) => encodeRecord(text(p))))
  fs.writeFileSync(file, image)
  return image
}

describe('append and scan', () => {
  test('round trip', () => {
    const fd = fs.openSync(file, 'a')
    for (const p of ['one', 'two two', 'three three three']) appendRecord(fd, text(p))
    fs.closeSync(fd)

    const scan = readLog(file)
    expect(strings(scan.records)).toEqual(['one', 'two two', 'three three three'])
    expect(scan.torn).toBe(false)
    expect(scan.goodEnd).toBe(fs.statSync(file).size)
  })

  test('empty file is an empty log', () => {
    fs.writeFileSync(file, '')
    expect(recoverLog(file)).toEqual({ records: [], goodEnd: 0, torn: false })
  })

  test('a short write is retried until the record is complete', () => {
    const chunks: Buffer[] = []
    let synced = 0
    const io: LogIo = {
      writeSync: (_fd, buf, offset, length) => {
        const n = Math.min(3, length) // the kernel accepts at most 3 bytes per call
        chunks.push(Buffer.from(buf.subarray(offset, offset + n)))
        return n
      },
      fdatasyncSync: () => void synced++
    }
    appendRecord(-1, text('a payload longer than three bytes'), io)

    expect(chunks.length).toBeGreaterThan(5)
    expect(Buffer.concat(chunks)).toEqual(encodeRecord(text('a payload longer than three bytes')))
    expect(synced).toBe(1)
  })

  test('the sync happens only after every byte is written', () => {
    const events: string[] = []
    const io: LogIo = {
      writeSync: (_fd, _buf, _offset, length) => {
        events.push('write')
        return Math.min(4, length)
      },
      fdatasyncSync: () => void events.push('sync')
    }
    writeFully(-1, text('123456789'), io)
    expect(events).toEqual(['write', 'write', 'write'])
    appendRecord(-1, text('x'), io)
    expect(events.at(-1)).toBe('sync')
    expect(events.filter((e) => e === 'sync')).toHaveLength(1)
  })

  test('empty and oversized payloads are never written', () => {
    expect(() => encodeRecord(new Uint8Array(0))).toThrow(RangeError)
    expect(() => encodeRecord({ length: MAX_RECORD + 1 } as Uint8Array)).toThrow(RangeError)
  })
})

describe('torn tail', () => {
  test('a cut at every byte offset of the last record truncates to the last good record', () => {
    const first = encodeRecord(text('first record'))
    const last = encodeRecord(text('the last record, torn'))
    for (let cut = 1; cut < last.length; cut++) {
      fs.writeFileSync(file, Buffer.concat([first, last.subarray(0, cut)]))

      const scan = recoverLog(file)
      expect(strings(scan.records), `cut=${cut}`).toEqual(['first record'])
      expect(scan.torn, `cut=${cut}`).toBe(true)
      expect(fs.readFileSync(file), `cut=${cut}`).toEqual(first)
    }
  })

  test('a torn first record leaves an empty log', () => {
    const only = encodeRecord(text('only'))
    fs.writeFileSync(file, only.subarray(0, HEADER_SIZE + 2))
    expect(recoverLog(file).records).toEqual([])
    expect(fs.statSync(file).size).toBe(0)
  })

  test('a complete record is never cut', () => {
    const image = writeLog('first', 'second')
    expect(strings(recoverLog(file).records)).toEqual(['first', 'second'])
    expect(fs.readFileSync(file)).toEqual(image)
  })

  test('a zero-filled tail is a torn append', () => {
    const first = encodeRecord(text('first'))
    fs.writeFileSync(file, Buffer.concat([first, Buffer.alloc(40)]))
    expect(strings(recoverLog(file).records)).toEqual(['first'])
    expect(fs.readFileSync(file)).toEqual(first)
  })

  test('a final record with a bad CRC that reaches end of file is a torn append', () => {
    const image = writeLog('first', 'second')
    image[image.length - 1] ^= 0xff
    fs.writeFileSync(file, image)
    expect(strings(recoverLog(file).records)).toEqual(['first'])
    expect(fs.statSync(file).size).toBe(encodeRecord(text('first')).length)
  })

  test('readLog reports a torn tail but does not truncate', () => {
    const image = Buffer.concat([encodeRecord(text('first')), encodeRecord(text('second')).subarray(0, 5)])
    fs.writeFileSync(file, image)
    const scan = readLog(file)
    expect(strings(scan.records)).toEqual(['first'])
    expect(scan.torn).toBe(true)
    expect(fs.readFileSync(file)).toEqual(image)
  })
})

describe('corruption', () => {
  function expectCorrupt(image: Buffer, offset: number): void {
    fs.writeFileSync(file, image)
    let caught: unknown
    try {
      recoverLog(file)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(CorruptLogError)
    expect((caught as CorruptLogError).offset).toBe(offset)
    expect(fs.readFileSync(file)).toEqual(image) // not modified
  }

  test('a CRC mismatch in a record followed by a complete record is corruption', () => {
    const image = writeLog('first', 'second', 'third')
    image[HEADER_SIZE + 1] ^= 0x01 // inside the first payload
    expectCorrupt(image, 0)
  })

  test('a CRC mismatch in a middle record is reported at its offset', () => {
    const image = writeLog('first', 'second', 'third')
    const secondAt = encodeRecord(text('first')).length
    image[secondAt + HEADER_SIZE] ^= 0x80
    expectCorrupt(image, secondAt)
  })

  test('a zero length followed by data is corruption', () => {
    const first = encodeRecord(text('first'))
    const bad = Buffer.alloc(HEADER_SIZE) // length 0, crc 0
    expectCorrupt(Buffer.concat([first, bad, encodeRecord(text('after'))]), first.length)
  })

  test('an oversized length is corruption, even at the tail', () => {
    const first = encodeRecord(text('first'))
    const bad = Buffer.alloc(HEADER_SIZE + 4, 1)
    bad.writeUInt32LE(MAX_RECORD + 1, 0)
    expectCorrupt(Buffer.concat([first, bad]), first.length)
  })

  test('scanBuffer is pure', () => {
    const image = Buffer.concat([encodeRecord(text('a')), encodeRecord(text('b'))])
    const copy = Buffer.from(image)
    scanBuffer(image)
    expect(image).toEqual(copy)
  })
})
