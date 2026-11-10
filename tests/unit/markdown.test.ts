// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderMarkdown, sanitizeHtml } from '../../client/src/lib/markdown';

describe('renderMarkdown', () => {
  it('renders the required Markdown features', () => {
    const html = renderMarkdown(
      [
        '# H1',
        '**bold** *italic* `code` [link](https://example.com)',
        '- item',
        '1. one',
        '> quote',
        '```js\nconst x = 1;\n```',
        '| a | b |\n|---|---|\n| 1 | 2 |',
      ].join('\n\n'),
    );
    expect(html).toContain('<h1>H1</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('<ul>');
    expect(html).toContain('<ol>');
    expect(html).toContain('<blockquote>');
    expect(html).toMatch(/<pre><code class="language-js">const x = 1;/);
    expect(html).toContain('<table>');
  });

  it('does not emit raw HTML from the source', () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
  });

  it('does not produce javascript: links', () => {
    const html = renderMarkdown('[x](javascript:alert(1)) [y](JaVaScRiPt:alert(1))');
    expect(html.toLowerCase()).not.toContain('href="javascript:');
  });
});

// Tested directly: markdown-it's html:false already escapes raw HTML, so the tests above would
// pass even if DOMPurify were missing. These prove the second layer works on its own.
describe('sanitizeHtml', () => {
  it('strips <script>', () => {
    expect(sanitizeHtml('<p>ok</p><script>alert(1)</script>')).toBe('<p>ok</p>');
  });

  it('strips event handler attributes', () => {
    const out = sanitizeHtml('<img src="x" onerror="alert(1)"><a href="#" onclick="alert(1)">a</a>');
    expect(out).not.toMatch(/onerror|onclick/i);
  });

  it('strips javascript: URLs', () => {
    expect(sanitizeHtml('<a href="javascript:alert(1)">a</a>')).not.toMatch(/javascript:/i);
  });
});
