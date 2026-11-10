import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ConnectionStatus as Status } from '../hooks/useCollabDoc';
import { ConnectionStatus } from './ConnectionStatus';

export function Toolbar({ docId, status }: { docId: string; status: Status }) {
  const [copied, setCopied] = useState(false);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      window.prompt('Copy this link:', window.location.href);
    }
  };

  return (
    <header className="toolbar">
      <Link to="/" className="brand">Markdown Collab</Link>
      <code className="doc-id" title="Document ID">{docId}</code>
      <button type="button" onClick={copyLink}>{copied ? 'Copied!' : 'Copy link'}</button>
      <span className="spacer" />
      <ConnectionStatus status={status} />
    </header>
  );
}
