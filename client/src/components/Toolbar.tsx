import { useState } from 'react'
import type * as Y from 'yjs'
import type { ConnectionState } from '../hooks/useCollabDoc'
import { downloadMarkdown, markdownFileName } from '../lib/download'
import { ConnectionStatus } from './ConnectionStatus'
import { SaveStatus } from './SaveStatus'

export function Toolbar({
  docId,
  ytext,
  status,
  saved
}: {
  docId: string
  ytext: Y.Text | undefined
  status: ConnectionState
  saved: boolean
}) {
  const [copied, setCopied] = useState(false)

  const download = () => {
    if (!ytext) return
    const text = ytext.toString()
    downloadMarkdown(text, markdownFileName(text, docId))
  }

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
      <button onClick={download} disabled={!ytext} title="Save this document as a Markdown file">
        Download .md
      </button>
      <span className="spacer" />
      <ConnectionStatus status={status} />
      <SaveStatus saved={saved} />
    </header>
  )
}
