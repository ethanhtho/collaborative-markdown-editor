import { markdown } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { basicSetup } from 'codemirror'
import { useEffect, useRef } from 'react'
import { yCollab } from 'y-codemirror.next'
import type { WebsocketProvider } from 'y-websocket'
import type * as Y from 'yjs'
import { randomIdentity } from '../lib/identity'

/** CodeMirror bound to the shared Y.Text. Yjs does all merging; this only wires the binding. */
export function EditorPane({ ytext, provider }: { ytext: Y.Text; provider: WebsocketProvider }) {
  const host = useRef<HTMLDivElement>(null)

  useEffect(() => {
    provider.awareness.setLocalStateField('user', randomIdentity())
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: ytext.toString(),
        extensions: [basicSetup, markdown(), EditorView.lineWrapping, yCollab(ytext, provider.awareness)]
      })
    })
    return () => view.destroy()
  }, [ytext, provider])

  return <section className="pane editor-pane" ref={host} aria-label="Markdown source" />
}
