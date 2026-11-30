import DOMPurify from 'dompurify'
import MarkdownIt from 'markdown-it'

// html: false makes markdown-it escape raw HTML. DOMPurify is the second layer: the document is
// shared with anyone who has the URL, so the preview must never run markup from the source.
const md = new MarkdownIt({ html: false, linkify: true })

export function renderMarkdown(source: string): string {
  return DOMPurify.sanitize(md.render(source))
}
