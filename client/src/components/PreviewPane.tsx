import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { renderMarkdown } from '../lib/markdown'

const DEBOUNCE_MS = 100

export function PreviewPane({ ytext }: { ytext: Y.Text }) {
  const [html, setHtml] = useState(() => renderMarkdown(ytext.toString()))

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const render = () => setHtml(renderMarkdown(ytext.toString()))
    const onChange = () => {
      clearTimeout(timer)
      timer = setTimeout(render, DEBOUNCE_MS)
    }
    ytext.observe(onChange)
    render()
    return () => {
      ytext.unobserve(onChange)
      clearTimeout(timer)
    }
  }, [ytext])

  // `html` has been through DOMPurify (lib/markdown.ts).
  return <section className="pane preview-pane" aria-label="Preview" data-testid="preview" dangerouslySetInnerHTML={{ __html: html }} />
}
