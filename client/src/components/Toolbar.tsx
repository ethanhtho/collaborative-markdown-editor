import { useState } from 'react'
import type { ConnectionState } from '../hooks/useCollabDoc'
import { ConnectionStatus } from './ConnectionStatus'
import { SaveStatus } from './SaveStatus'

export function Toolbar({ docId, status, saved }: { docId: string; status: ConnectionState; saved: boolean }) {
  const [copied, setCopied] = useState(false)

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      window.prompt('Copy this link', window.location.href) // clipboard blocked (e.g. plain http)
    }
  }

  return (
    <header className="toolbar">
      <a className="brand" href="/">
        Markdown
      </a>
      <code className="doc-id" title="Document ID">
        {docId}
      </code>
      <button onClick={copyLink}>{copied ? 'Copied' : 'Copy link'}</button>
      <span className="spacer" />
      <ConnectionStatus status={status} />
      <SaveStatus saved={saved} />
    </header>
  )
}
