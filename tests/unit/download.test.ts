import { describe, expect, test } from 'vitest'
import { markdownFileName } from '../../client/src/lib/download'

describe('markdownFileName', () => {
  test('uses the first heading, as a lowercase slug', () => {
    expect(markdownFileName('# Demo notes\ntext', 'abc123')).toBe('demo-notes.md')
    expect(markdownFileName('intro\n## Week 3: Sync & Crashes!\n# Later', 'abc123')).toBe('week-3-sync-crashes.md')
    expect(markdownFileName('# Café résumé ##', 'abc123')).toBe('café-résumé.md')
  })

  test('falls back to the document id when there is no usable heading', () => {
    expect(markdownFileName('', 'abc123')).toBe('abc123.md')
    expect(markdownFileName('no heading here\n#hashtag', 'abc123')).toBe('abc123.md')
    expect(markdownFileName('# !!!', 'abc123')).toBe('abc123.md')
  })

  test('long headings are cut to 60 characters without a trailing dash', () => {
    const name = markdownFileName(`# ${'word '.repeat(30)}`, 'abc123')
    expect(name.length).toBeLessThanOrEqual(63)
    expect(name).toMatch(/^word(-word)*\.md$/)
  })
})
