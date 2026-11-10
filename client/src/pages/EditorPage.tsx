import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { getDoc } from '../lib/api';
import { useCollabDoc } from '../hooks/useCollabDoc';
import { Toolbar } from '../components/Toolbar';
import { EditorPane } from '../components/EditorPane';
import { PreviewPane } from '../components/PreviewPane';
import { NotFoundPage } from './NotFoundPage';

type Lookup = { state: 'loading' } | { state: 'missing' } | { state: 'error'; message: string } | { state: 'ok' };

/** DESIGN §4.3 step 4: check the doc exists before opening the WebSocket. */
export function EditorPage() {
  const { docId = '' } = useParams();
  const [lookup, setLookup] = useState<Lookup>({ state: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setLookup({ state: 'loading' });
    getDoc(docId).then(
      (meta) => !cancelled && setLookup(meta ? { state: 'ok' } : { state: 'missing' }),
      (err: unknown) => !cancelled && setLookup({ state: 'error', message: String(err) }),
    );
    return () => {
      cancelled = true;
    };
  }, [docId]);

  if (lookup.state === 'loading') return <p className="centered">Loading…</p>;
  if (lookup.state === 'missing') return <NotFoundPage />;
  if (lookup.state === 'error') return <p className="centered">Could not reach the server: {lookup.message}</p>;
  return <CollabEditor docId={docId} />;
}

function CollabEditor({ docId }: { docId: string }) {
  const { collab, status } = useCollabDoc(docId);
  return (
    <div className="editor-page">
      <Toolbar docId={docId} status={status} />
      {collab && (
        <main className="panes">
          <EditorPane collab={collab} />
          <PreviewPane ytext={collab.ytext} />
        </main>
      )}
    </div>
  );
}
