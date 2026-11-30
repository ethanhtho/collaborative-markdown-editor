// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { renderMarkdown } from '../../client/src/lib/markdown'

describe('markdown preview', () => {
  test('script tags and event handlers are stripped', () => {
    const payloads = [
      '<script>alert(1)</script>',
      '<img src=x onerror="alert(1)">',
      'text <svg onload=alert(1)> more',
      '[click](javascript:alert(1))',
      '<a href="javascript:alert(1)">x</a>',
      '<iframe src="https://example.com"></iframe>'
    ]
    for (const payload of payloads) {
      const dom = document.createElement('div')
      dom.innerHTML = renderMarkdown(payload)
      expect(dom.querySelector('script, iframe, svg, img'), payload).toBeNull()
      for (const el of dom.querySelectorAll('*')) {
        for (const attr of el.attributes) {
          expect(attr.name.startsWith('on'), `${payload} -> ${attr.name}`).toBe(false)
          expect(attr.value.toLowerCase(), payload).not.toContain('javascript:')
        }
      }
    }
  })

  test('renders the required Markdown features', () => {
    const html = renderMarkdown(
      [
        '# Heading',
        '',
        '**bold** and *italic* and `code` and [a link](https://example.com)',
        '',
        '- item one',
        '- item two',
        '',
        '> quoted',
        '',
        '```js',
        'const x = 1',
        '```',
        '',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |'
      ].join('\n')
    )
    const dom = document.createElement('div')
    dom.innerHTML = html
    for (const selector of ['h1', 'strong', 'em', 'p code', 'a[href="https://example.com"]', 'ul li', 'blockquote', 'pre code', 'table td']) {
      expect(dom.querySelector(selector), selector).not.toBeNull()
    }
  })
})
