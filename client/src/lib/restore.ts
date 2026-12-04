import type * as Y from 'yjs'

/**
 * Replaces the whole document with `text` in one Yjs transaction (DESIGN.md 7.3). That makes the
 * restore one ordinary edit: broadcast to everyone, appended to the log as one record, and
 * acknowledged like any other, so the history before it is kept. No diffing (Section 12): it
 * deletes everything and inserts the old text. Returns false, changing nothing, if the text is
 * already equal.
 */
export function restoreText(ytext: Y.Text, text: string): boolean {
  if (ytext.toString() === text) return false
  const doc = ytext.doc
  if (!doc) throw new Error('restoreText: the Y.Text is not attached to a Y.Doc')
  doc.transact(() => {
    ytext.delete(0, ytext.length)
    ytext.insert(0, text)
  })
  return true
}
