// Download the document as a Markdown file. Runs entirely in the browser: the file is the text this
// tab shows, including edits the server has not acknowledged yet, so it also works offline.

/** File name from the first Markdown heading ("# Demo notes" → "demo-notes.md"), else the document id. */
export function markdownFileName(text: string, docId: string): string {
  const heading = /^#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(text)?.[1] ?? ''
  const slug = heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
  return `${slug || docId}.md`
}

export function downloadMarkdown(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
