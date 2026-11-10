import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';

/**
 * DESIGN §7.2: markdown-it with raw HTML disabled, then DOMPurify as a second layer.
 * Documents are editable by anyone with the URL, so the preview must never run injected script.
 */
const md = new MarkdownIt({ html: false, linkify: true });

export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html);
}

export function renderMarkdown(source: string): string {
  return sanitizeHtml(md.render(source));
}
