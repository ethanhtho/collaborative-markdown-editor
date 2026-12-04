import { useEffect, useState } from 'react'
import { EditorPane } from '../components/EditorPane'
import { HistoryPane } from '../components/HistoryPane'
import { PreviewPane } from '../components/PreviewPane'
import { Toolbar } from '../components/Toolbar'
import { useCollabDoc } from '../hooks/useCollabDoc'
import { fetchDocument } from '../lib/api'
import { NotFoundPage } from './NotFoundPage'

type Lookup = 'loading' | 'found' | 'missing' | 'error'

export function EditorPage({ docId }: { docId: string }) {
  const [lookup, setLookup] = useState<Lookup>('loading')

  useEffect(() => {
    let cancelled = false
    fetchDocument(docId).then(
      (meta) => !cancelled && setLookup(meta ? 'found' : 'missing'),
      () => !cancelled && setLookup('error')
    )
    return () => {
      cancelled = true
    }
  }, [docId])

  if (lookup === 'loading') return <main className="centered">Loading…</main>
  if (lookup === 'missing') return <NotFoundPage />
  if (lookup === 'error') return <NotFoundPage message="Could not reach the server" />
  return <Editor docId={docId} />
}

/** Mounted only once the document is known to exist, so the WebSocket is never opened for a bad id. */
function Editor({ docId }: { docId: string }) {
  const { ytext, provider, status, saved } = useCollabDoc(docId)
  const [historyOpen, setHistoryOpen] = useState(false)
  return (
    <div className="editor-page">
      <Toolbar
        docId={docId}
        ytext={ytext}
        status={status}
        saved={saved}
        historyOpen={historyOpen}
        onToggleHistory={() => setHistoryOpen((open) => !open)}
      />
      {ytext && provider && (
        <div className="panes">
          <EditorPane ytext={ytext} provider={provider} />
          {/* History replaces the live preview; the editor stays live beside it. */}
          {historyOpen ? (
            <HistoryPane docId={docId} ytext={ytext} onRestored={() => setHistoryOpen(false)} />
          ) : (
            <PreviewPane ytext={ytext} />
          )}
        </div>
      )}
    </div>
  )
}
