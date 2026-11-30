// Per-document storage on top of log.ts (DESIGN.md 6). Author-owned: review every change line by line.
//
//   DATA_DIR/docs/<id>/meta.json       the "document exists" marker
//   DATA_DIR/docs/<id>/log.<gen>       current log
//   DATA_DIR/docs/<id>/log.<gen>.tmp   only during compaction
//
// Everything here is synchronous on purpose: load-before-serve and append-before-ack depend on it.
import fs from 'node:fs'
import path from 'node:path'
import * as Y from 'yjs'
import { appendRecord, CorruptLogError, encodeRecord, fsyncDir, readLog, realIo, recoverLog, writeFully, type LogIo } from './log'

/** Transaction origin for replayed records, so the write path never re-appends them. */
export const LOAD_ORIGIN = Symbol('load')
export const DEFAULT_COMPACT_THRESHOLD = 500
export const CONTENT = 'content'

export interface Meta {
  id: string
  createdAt: number
}

/** Storage can no longer be trusted to match memory. The caller must fail-stop. */
export class FatalPersistenceError extends Error {}

// ---------------------------------------------------------------------------------------------
// Test faults (DESIGN.md 8). Parsed only when NODE_ENV=test.

export interface Faults {
  appendFailAfter?: number
  tornAppendAfter?: number
  crashInCompaction?: 'before-rename' | 'after-rename'
  /** Successful appends so far, across all documents. */
  appends: number
}

export function parseFault(value: string): Faults {
  const [kind, arg] = value.split(':')
  const n = Number(arg)
  if (kind === 'append-fail-after' && Number.isInteger(n) && n >= 0) return { appendFailAfter: n, appends: 0 }
  if (kind === 'torn-append-after' && Number.isInteger(n) && n >= 0) return { tornAppendAfter: n, appends: 0 }
  if (kind === 'crash-in-compaction' && (arg === 'before-rename' || arg === 'after-rename')) {
    return { crashInCompaction: arg, appends: 0 }
  }
  throw new Error(`unknown TEST_FAULT: ${value}`)
}

function killSelf(): never {
  process.kill(process.pid, 'SIGKILL')
  throw new Error('SIGKILL did not terminate the process')
}

// ---------------------------------------------------------------------------------------------
// Layout

export function docsRoot(dataDir: string): string {
  return path.join(dataDir, 'docs')
}

export function docDir(dataDir: string, docId: string): string {
  return path.join(docsRoot(dataDir), docId)
}

function logName(gen: number): string {
  return `log.${gen}`
}

function listLogs(dir: string): { gens: number[]; tmps: string[] } {
  const gens: number[] = []
  const tmps: string[] = []
  for (const name of fs.readdirSync(dir)) {
    if (/^log\.\d+$/.test(name)) gens.push(Number(name.slice(4)))
    else if (/^log\.\d+\.tmp$/.test(name)) tmps.push(name)
  }
  gens.sort((a, b) => a - b)
  return { gens, tmps }
}

// ---------------------------------------------------------------------------------------------
// Creation and lookup

/** Creates the data directory tree and removes half-created documents (no meta.json). */
export function initDataDir(dataDir: string): void {
  const root = docsRoot(dataDir)
  fs.mkdirSync(root, { recursive: true })
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !fs.existsSync(path.join(root, entry.name, 'meta.json'))) {
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true })
    }
  }
}

/**
 * Creates a document (6.1). log.0 becomes durable before meta.json, so the marker never points
 * at a missing log. A crash partway leaves a directory without meta.json, which is not a document.
 */
export function createDoc(dataDir: string, docId: string, now: number = Date.now()): Meta {
  const dir = docDir(dataDir, docId)
  fs.mkdirSync(dir)

  const logFd = fs.openSync(path.join(dir, logName(0)), 'wx')
  try {
    fs.fsyncSync(logFd)
  } finally {
    fs.closeSync(logFd)
  }
  fsyncDir(dir)

  const meta: Meta = { id: docId, createdAt: now }
  const tmp = path.join(dir, 'meta.json.tmp')
  const metaFd = fs.openSync(tmp, 'w')
  try {
    writeFully(metaFd, Buffer.from(JSON.stringify(meta)))
    fs.fsyncSync(metaFd)
  } finally {
    fs.closeSync(metaFd)
  }
  fs.renameSync(tmp, path.join(dir, 'meta.json'))
  fsyncDir(dir)
  fsyncDir(docsRoot(dataDir))
  return meta
}

/** A document exists iff its meta.json exists. */
export function readMeta(dataDir: string, docId: string): Meta | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(docDir(dataDir, docId), 'meta.json'), 'utf8')) as Meta
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

// ---------------------------------------------------------------------------------------------
// Read-only inspection (used by tests)

/** Replays the current log into a fresh Y.Doc. Never truncates or deletes anything. */
export function loadDocFromDisk(dataDir: string, docId: string): Y.Doc {
  const dir = docDir(dataDir, docId)
  const { gens } = listLogs(dir)
  if (gens.length === 0) throw new Error(`no log file doc=${docId}`)
  const { records } = readLog(path.join(dir, logName(gens[gens.length - 1])))
  const doc = new Y.Doc()
  for (const record of records) Y.applyUpdate(doc, record, LOAD_ORIGIN)
  return doc
}

export function readDocFromDisk(dataDir: string, docId: string): string {
  return loadDocFromDisk(dataDir, docId).getText(CONTENT).toString()
}

// ---------------------------------------------------------------------------------------------
// Open document: load, append, compact

export interface StoreOptions {
  compactThreshold?: number
  faults?: Faults
  io?: LogIo
}

export class DocStore {
  private closed = false

  private constructor(
    private readonly dir: string,
    readonly docId: string,
    private readonly doc: Y.Doc,
    private fd: number,
    private gen: number,
    private records: number,
    private readonly threshold: number,
    private readonly faults: Faults | undefined,
    private readonly io: LogIo
  ) {}

  /**
   * Load path, 6.3 steps 1-6 (the caller registers the update listener right after).
   * Synchronous: the doc is fully loaded when this returns. Throws if the log is corrupt.
   */
  static open(dataDir: string, docId: string, doc: Y.Doc, opts: StoreOptions = {}): DocStore {
    const dir = docDir(dataDir, docId)

    // 1. Compaction leftovers: .tmp files, and every log generation below the highest.
    const { gens, tmps } = listLogs(dir)
    if (gens.length === 0) throw new Error(`no log file doc=${docId}`)
    const gen = gens[gens.length - 1]
    const stale = [...tmps, ...gens.slice(0, -1).map(logName)]
    for (const name of stale) fs.unlinkSync(path.join(dir, name))
    if (stale.length > 0) fsyncDir(dir)

    // 2-4. Scan. A torn tail is truncated; corruption throws and the file is left as it is.
    const logPath = path.join(dir, logName(gen))
    let records: Uint8Array[]
    try {
      records = recoverLog(logPath).records
    } catch (err) {
      if (err instanceof CorruptLogError) {
        console.error(`ERROR persistence: corrupt record doc=${docId} offset=${err.offset}`)
      }
      throw err
    }

    // 5. Replay, tagged so the write path ignores it.
    Y.transact(
      doc,
      () => {
        for (const record of records) Y.applyUpdate(doc, record, LOAD_ORIGIN)
      },
      LOAD_ORIGIN
    )

    // 6. Append fd and record counter.
    const fd = fs.openSync(logPath, 'a')
    return new DocStore(
      dir,
      docId,
      doc,
      fd,
      gen,
      records.length,
      opts.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD,
      opts.faults,
      opts.io ?? realIo
    )
  }

  get recordCount(): number {
    return this.records
  }

  get generation(): number {
    return this.gen
  }

  /** Write path (6.2). When this returns, the update is on disk. Any throw is fatal for the caller. */
  append(update: Uint8Array): void {
    if (this.closed) throw new Error(`append after close doc=${this.docId}`)
    const f = this.faults
    if (f?.appendFailAfter !== undefined && f.appends >= f.appendFailAfter) {
      throw new Error('TEST_FAULT append-fail-after')
    }
    if (f?.tornAppendAfter !== undefined && f.appends >= f.tornAppendAfter) {
      const record = encodeRecord(update)
      writeFully(this.fd, record.subarray(0, record.length >> 1), this.io)
      killSelf()
    }
    appendRecord(this.fd, update, this.io)
    this.records++
    if (f) f.appends++
  }

  /**
   * Compacts if the record counter is over the threshold (6.5). Returns true if it compacted.
   * An ordinary failure is logged and returns false. Throws FatalPersistenceError only when the
   * new log is already in use but its rename may not be durable.
   */
  compactIfNeeded(): boolean {
    if (this.closed || this.records <= this.threshold) return false
    return this.compact()
  }

  compact(): boolean {
    const next = this.gen + 1
    const tmpPath = path.join(this.dir, `${logName(next)}.tmp`)
    let newFd: number | undefined
    try {
      // 1. Nothing can interleave: this runs synchronously between updates.
      const snapshot = Y.encodeStateAsUpdate(this.doc)
      // 2. One snapshot record in the .tmp file. This fd stays open and becomes the append fd.
      newFd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND, 0o644)
      writeFully(newFd, encodeRecord(snapshot), this.io)
      fs.fsyncSync(newFd)
      if (this.faults?.crashInCompaction === 'before-rename') killSelf()
      // 3. Commit point.
      fs.renameSync(tmpPath, path.join(this.dir, logName(next)))
    } catch (err) {
      if (newFd !== undefined) {
        try {
          fs.closeSync(newFd)
        } catch {}
      }
      try {
        fs.unlinkSync(tmpPath)
      } catch {}
      console.error(`ERROR persistence: compaction failed doc=${this.docId}: ${errorText(err)}`)
      return false
    }

    // 4. Appends go to the new file from here on, so the rename must be durable.
    const oldFd = this.fd
    const oldPath = path.join(this.dir, logName(this.gen))
    this.fd = newFd
    this.gen = next
    this.records = 1
    try {
      fsyncDir(this.dir)
    } catch (err) {
      throw new FatalPersistenceError(`directory fsync after compaction rename failed: ${errorText(err)}`)
    }
    if (this.faults?.crashInCompaction === 'after-rename') killSelf()

    // 5. Drop the old log. Failures are harmless: the next load deletes lower generations.
    try {
      fs.closeSync(oldFd)
      fs.unlinkSync(oldPath)
      fsyncDir(this.dir)
    } catch {}
    return true
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    fs.closeSync(this.fd)
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
