// Read-only document history (DESIGN.md 4.2, 7.3): the text after the first N records of the
// current log. Never writes, truncates, or deletes anything. Safe while the document is open:
// every persistence step is synchronous, so this runs between appends and compactions, never
// during one.
import fs from 'node:fs'
import path from 'node:path'
import * as Y from 'yjs'
import { readLog } from './log'
import { CONTENT, docDir } from './persistence'

export interface HistoryView {
  /** Current log generation. Everything before the last compaction is folded into record 1. */
  generation: number
  /** Records in the current log. */
  records: number
  /** Records replayed: the requested count, capped at `records`. */
  upTo: number
  /** Document text after replaying `upTo` records. */
  text: string
}

/** Same rule as the load path (6.3): the highest log generation is the current one. */
function currentGeneration(dir: string): number {
  const gens = fs
    .readdirSync(dir)
    .filter((name) => /^log\.\d+$/.test(name))
    .map((name) => Number(name.slice(4)))
  if (gens.length === 0) throw new Error(`no log file in ${dir}`)
  return Math.max(...gens)
}

/** Replays the first `upTo` records (all of them if omitted). Throws CorruptLogError on a corrupt log. */
export function readHistory(dataDir: string, docId: string, upTo?: number): HistoryView {
  const dir = docDir(dataDir, docId)
  const generation = currentGeneration(dir)
  const { records } = readLog(path.join(dir, `log.${generation}`))
  const count = Math.min(upTo ?? records.length, records.length)
  const doc = new Y.Doc()
  try {
    for (let i = 0; i < count; i++) Y.applyUpdate(doc, records[i])
    return { generation, records: records.length, upTo: count, text: doc.getText(CONTENT).toString() }
  } finally {
    doc.destroy()
  }
}
