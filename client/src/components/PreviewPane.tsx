import { useEffect, useState } from 'react';
import type * as Y from 'yjs';
import { renderMarkdown } from '../lib/markdown';

const DEBOUNCE_MS = 100;

/** Sanitized live preview of the shared text, re-rendered on change (debounced, DESIGN §5.2). */
export function PreviewPane({ ytext }: { ytext: Y.Text }) {
  const [html, setHtml] = useState(() => renderMarkdown(ytext.toString()));

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const render = () => setHtml(renderMarkdown(ytext.toString()));
    const onChange = () => {
      clearTimeout(timer);
      timer = setTimeout(render, DEBOUNCE_MS);
    };
    render();
    ytext.observe(onChange);
    return () => {
      clearTimeout(timer);
      ytext.unobserve(onChange);
    };
  }, [ytext]);

  // `html` is produced by renderMarkdown, which sanitizes with DOMPurify.
  return <div className="preview-pane markdown-body" data-testid="preview" dangerouslySetInnerHTML={{ __html: html }} />;
}
