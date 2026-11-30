import type { ConnectionState } from '../hooks/useCollabDoc'

const LABEL: Record<ConnectionState, string> = {
  connecting: 'connecting',
  syncing: 'connected · syncing',
  synced: 'connected · synced',
  offline: 'offline'
}

const HINT: Record<ConnectionState, string> = {
  connecting: 'Opening the connection.',
  syncing: 'Connected. Exchanging changes with the server.',
  synced: "In sync with the server's memory. See the save indicator for what is on disk.",
  offline:
    'Not connected. You can keep typing: your edits stay in this tab and are sent when the connection returns. They are lost if you reload or close the tab while offline.'
}

export function ConnectionStatus({ status }: { status: ConnectionState }) {
  return (
    <span className={`pill pill-${status}`} title={HINT[status]} data-testid="connection-status">
      {LABEL[status]}
    </span>
  )
}
