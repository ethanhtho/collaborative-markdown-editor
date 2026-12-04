import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { fetchHistory, type HistoryView } from '../lib/api'
import { renderMarkdown } from '../lib/markdown'
import { restoreText } from '../lib/restore'

/**
 * History (DESIGN.md 7.3): the document as the server's log had it after record N. It reads the
 * server's disk, so edits that are not saved yet are not in it. Browsing never edits; only the
 * Restore button does, and it restores the version on screen as one new edit.
 */
export function HistoryPane({ docId, ytext, onRestored }: { docId: string; ytext: Y.Text; onRestored: () => void }) {
  /** null = the latest record. */
  const [position, setPosition] = useState<number | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState<HistoryView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState(false)

  useEffect(() => {
    // Dragging the slider sends a request per step; aborting keeps only the newest one.
    const abort = new AbortController()
    fetchHistory(docId, position ?? undefined, abort.signal).then(
      (next) => {
        setView(next)
        setError(null)
      },
      (err: unknown) => {
        if (!abort.signal.aborted) setError(err instanceof Error ? err.message : String(err))
      }
    )
    return () => abort.abort()
  }, [docId, position, refresh])

  /** Back to the newest record, re-reading the record count (it grows as people edit). */
  const latest = () => {
    setPosition(null)
    setRefresh((n) => n + 1)
  }

  // Only the version on screen can be restored: not while the slider is ahead of the last
  // response, and not the latest record, which is the current saved document.
  const restorable = view !== null && position === view.upTo && view.upTo < view.records

  const restore = () => {
    if (!view || !restorable) return
    const ok = window.confirm(
      `Replace the whole document with record ${view.upTo} of ${view.records}?\n\n` +
        'Everyone editing sees the change. Nothing is lost: the restore is saved as a new edit, ' +
        'so you can restore a later record to go back.'
    )
    if (!ok) return
    restoreText(ytext, view.text)
    onRestored()
  }

  return (
    <section className="pane history-pane" aria-label="History" data-testid="history">
      <div className="history-controls">
        <input
          type="range"
          aria-label="History position"
          min={0}
          max={view?.records ?? 0}
          value={position ?? view?.records ?? 0}
          disabled={!view}
          onChange={(e) => setPosition(Number(e.target.value))}
        />
        <span className="history-position" data-testid="history-position">
          {view ? `Record ${view.upTo} of ${view.records}` : 'Loading…'}
        </span>
        <button onClick={latest} title="Show the newest saved record">
          Latest
        </button>
        <button onClick={() => setSource((s) => !s)} aria-pressed={source} title="Show the Markdown source">
          Source
        </button>
        <button
          className="history-restore"
          onClick={restore}
          disabled={!restorable}
          title={restorable ? 'Replace the document with this version' : 'Move the slider to an earlier record to restore it'}
        >
          Restore this version
        </button>
        {view && (
          <p className="history-note">
            Read-only view of the saved log on the server.{' '}
            {view.generation === 0
              ? 'Each record is one saved edit since the document was created.'
              : `It starts at the last compaction: record 1 is a snapshot of everything before it (log.${view.generation}).`}
          </p>
        )}
      </div>
      {error && (
        <p className="error history-empty" role="alert">
          {error}
        </p>
      )}
      {view &&
        (view.text === '' ? (
          <p className="history-empty" data-testid="history-empty">
            Empty document at record {view.upTo}.
          </p>
        ) : source ? (
          <pre className="history-source" data-testid="history-text">
            {view.text}
          </pre>
        ) : (
          // renderMarkdown sanitizes with DOMPurify, as in PreviewPane.
          <div className="preview-pane" data-testid="history-text" dangerouslySetInnerHTML={{ __html: renderMarkdown(view.text) }} />
        ))}
    </section>
  )
}
