// Append-only record log (DESIGN.md 6.1-6.3). Author-owned: review every change line by line.
//
// Record, little-endian, repeated until end of file:
//   [length u32][crc u32 = zlib.crc32(payload)][payload]
import fs from 'node:fs'
import zlib from 'node:zlib'

export const HEADER_SIZE = 8
export const MAX_RECORD = 64 * 1024 * 1024

/** The two syscalls on the append path, injectable so tests can fake short writes and failures. */
export interface LogIo {
  writeSync(fd: number, buf: Uint8Array, offset: number, length: number): number
  fdatasyncSync(fd: number): void
}

export const realIo: LogIo = {
  writeSync: (fd, buf, offset, length) => fs.writeSync(fd, buf, offset, length),
  fdatasyncSync: (fd) => fs.fdatasyncSync(fd)
}

export function encodeRecord(payload: Uint8Array): Buffer {
  if (payload.length === 0 || payload.length > MAX_RECORD) {
    throw new RangeError(`record payload length ${payload.length} out of range`)
  }
  const record = Buffer.allocUnsafe(HEADER_SIZE + payload.length)
  record.writeUInt32LE(payload.length, 0)
  record.writeUInt32LE(zlib.crc32(payload), 4)
  record.set(payload, HEADER_SIZE)
  return record
}

/** Writes all of `buf`. A single writeSync may write fewer bytes than asked, so loop. */
export function writeFully(fd: number, buf: Uint8Array, io: LogIo = realIo): void {
  let written = 0
  while (written < buf.length) {
    written += io.writeSync(fd, buf, written, buf.length - written)
  }
}

/** Appends one record and syncs it. When this returns, the record is on disk. */
export function appendRecord(fd: number, payload: Uint8Array, io: LogIo = realIo): void {
  writeFully(fd, encodeRecord(payload), io)
  io.fdatasyncSync(fd)
}

/** A complete record is damaged. This is not a torn tail; the data may have been acknowledged. */
export class CorruptLogError extends Error {
  constructor(
    readonly offset: number,
    reason: string
  ) {
    super(`corrupt record at offset ${offset}: ${reason}`)
    this.name = 'CorruptLogError'
  }
}

export interface Scan {
  /** Payloads of the good records, in file order. Views into the scanned buffer. */
  records: Uint8Array[]
  /** Offset just past the last good record. */
  goodEnd: number
  /** True iff bytes after `goodEnd` are a torn append. */
  torn: boolean
}

function allZeroFrom(buf: Buffer, offset: number): boolean {
  for (let i = offset; i < buf.length; i++) {
    if (buf[i] !== 0) return false
  }
  return true
}

/**
 * Scans a whole log image. Pure: it never touches the disk.
 * Torn tail (6.3 step 3) is reported in the result; corruption (6.3 step 4) throws.
 */
export function scanBuffer(buf: Buffer): Scan {
  const records: Uint8Array[] = []
  let offset = 0
  while (offset < buf.length) {
    if (buf.length - offset < HEADER_SIZE) {
      return { records, goodEnd: offset, torn: true } // incomplete header
    }
    const length = buf.readUInt32LE(offset)
    const crc = buf.readUInt32LE(offset + 4)
    const end = offset + HEADER_SIZE + length
    const lengthOk = length > 0 && length <= MAX_RECORD
    if (lengthOk && end <= buf.length && zlib.crc32(buf.subarray(offset + HEADER_SIZE, end)) === crc) {
      records.push(buf.subarray(offset + HEADER_SIZE, end))
      offset = end
      continue
    }
    // The record at `offset` failed a check. Decide: torn tail or corruption.
    if (allZeroFrom(buf, offset)) return { records, goodEnd: offset, torn: true }
    if (!lengthOk) throw new CorruptLogError(offset, `length ${length} out of range`)
    if (end >= buf.length) return { records, goodEnd: offset, torn: true } // reaches or passes EOF
    throw new CorruptLogError(offset, 'crc mismatch')
  }
  return { records, goodEnd: offset, torn: false }
}

function readWholeFile(fd: number): Buffer {
  const size = fs.fstatSync(fd).size
  const buf = Buffer.allocUnsafe(size)
  let read = 0
  while (read < size) {
    const n = fs.readSync(fd, buf, read, size - read, read)
    if (n === 0) break // file shrank underneath us
    read += n
  }
  return buf.subarray(0, read)
}

/** Read-only scan of a log file. Never truncates. Throws CorruptLogError. */
export function readLog(path: string): Scan {
  const fd = fs.openSync(path, 'r')
  try {
    return scanBuffer(readWholeFile(fd))
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Scan for the load path: a torn tail is cut off and the cut is synced.
 * On corruption this throws and leaves the file untouched.
 */
export function recoverLog(path: string): Scan {
  const fd = fs.openSync(path, 'r+')
  try {
    const scan = scanBuffer(readWholeFile(fd))
    if (scan.torn) {
      fs.ftruncateSync(fd, scan.goodEnd)
      fs.fsyncSync(fd)
    }
    return scan
  } finally {
    fs.closeSync(fd)
  }
}

/** Syncs a directory so that creates, renames, and unlinks inside it are durable. */
export function fsyncDir(dir: string): void {
  const fd = fs.openSync(dir, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}
