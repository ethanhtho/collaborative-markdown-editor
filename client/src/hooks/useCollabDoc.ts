import { useEffect, useState } from 'react'
import { WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import { trackDurability } from '../../../shared/src/durable'
import { wsBaseUrl } from '../lib/api'

export type ConnectionState = 'connecting' | 'syncing' | 'synced' | 'offline'

export interface Collab {
  ydoc: Y.Doc
  ytext: Y.Text
  provider: WebsocketProvider
}

/**
 * Owns the Y.Doc and provider for one document (DESIGN.md 5.2-5.4).
 * `saved` is driven only by durable acks, never by the sync state.
 */
export function useCollabDoc(docId: string): Partial<Collab> & { status: ConnectionState; saved: boolean } {
  const [collab, setCollab] = useState<Collab | null>(null)
  const [status, setStatus] = useState<ConnectionState>('connecting')
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    const ydoc = new Y.Doc()
    const provider = new WebsocketProvider(wsBaseUrl(), docId, ydoc) // room = docId
    const tracker = trackDurability(provider, ydoc, setSaved)

    // y-websocket retries with backoff forever. Once a socket has closed we report `offline`
    // until one opens again, instead of flickering to `connecting` on every retry.
    let closed = false
    const update = () => {
      if (provider.wsconnected) setStatus(provider.synced ? 'synced' : 'syncing')
      else setStatus(closed ? 'offline' : 'connecting')
    }
    const onStatus = ({ status }: { status: string }) => {
      if (status === 'connected') closed = false
      update()
    }
    const onClose = () => {
      closed = true
      update()
    }
    provider.on('status', onStatus)
    provider.on('sync', update)
    provider.on('connection-close', onClose)

    // When the browser reports the network gone, drop the socket now instead of waiting for
    // y-websocket's 30 s silence timeout. Reconnecting runs the normal Yjs sync; nothing is replaced.
    const goOffline = () => provider.disconnect()
    const goOnline = () => provider.connect()
    window.addEventListener('offline', goOffline)
    window.addEventListener('online', goOnline)

    setCollab({ ydoc, ytext: ydoc.getText('content'), provider })
    return () => {
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
      tracker.destroy()
      provider.destroy()
      ydoc.destroy()
      setCollab(null)
      setSaved(false)
      setStatus('connecting')
    }
  }, [docId])

  return { ...collab, status, saved }
}
