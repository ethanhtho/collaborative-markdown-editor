import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { wsBase } from '../lib/api';

export type ConnectionStatus = 'connecting' | 'syncing' | 'synced' | 'offline';

export interface CollabDoc {
  ydoc: Y.Doc;
  ytext: Y.Text;
  provider: WebsocketProvider;
}

/**
 * DESIGN §5.2/§5.3: owns the Y.Doc + provider lifecycle for one document.
 * Never replaces the local doc with the server's copy; Yjs sync merges in both directions.
 */
export function useCollabDoc(docId: string): { collab: CollabDoc | null; status: ConnectionStatus } {
  const [collab, setCollab] = useState<CollabDoc | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');

  useEffect(() => {
    const ydoc = new Y.Doc();
    // disableBc: cross-tab BroadcastChannel would keep same-browser windows in sync while
    // one is "offline", hiding the disconnect/reconnect behavior (G4) the demo must show.
    const provider = new WebsocketProvider(wsBase(), docId, ydoc, { disableBc: true });
    const ytext = ydoc.getText('content');

    const update = () => {
      if (provider.wsconnected) setStatus(provider.synced ? 'synced' : 'syncing');
      else if (provider.wsconnecting) setStatus('connecting');
      else setStatus('offline');
    };
    provider.on('status', update);
    provider.on('sync', update);
    provider.on('connection-close', update);
    update();
    setCollab({ ydoc, ytext, provider });

    return () => {
      provider.destroy();
      ydoc.destroy();
      setCollab(null);
    };
  }, [docId]);

  return { collab, status };
}
