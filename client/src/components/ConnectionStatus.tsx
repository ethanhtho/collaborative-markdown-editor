import type { ConnectionStatus as Status } from '../hooks/useCollabDoc';

const LABELS: Record<Status, string> = {
  connecting: 'connecting',
  syncing: 'connected · syncing',
  synced: 'connected · synced',
  offline: 'offline',
};

// DESIGN §5.3/§6.2: "synced" means in sync with the server's memory, not saved to disk.
const TITLES: Record<Status, string> = {
  connecting: 'Opening a connection to the server…',
  syncing: 'Connected; exchanging missing edits with the server.',
  synced: 'In sync with the server. (Synced is not the same as saved to disk.)',
  offline:
    'Offline. You can keep typing; edits are kept in this tab and sent when the connection returns. ' +
    'They are lost if you reload or close this tab while offline.',
};

export function ConnectionStatus({ status }: { status: Status }) {
  return (
    <span className={`status status-${status}`} data-testid="connection-status" title={TITLES[status]}>
      <span className="status-dot" aria-hidden="true" />
      {LABELS[status]}
    </span>
  );
}
