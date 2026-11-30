import { describe, expect, test } from 'vitest'
import { generateId, ID_PATTERN, isValidId } from '../../server/src/ids'

describe('ids', () => {
  test('generated ids match the pattern and differ', () => {
    const ids = Array.from({ length: 200 }, generateId)
    for (const id of ids) expect(id).toMatch(ID_PATTERN)
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('invalid ids are rejected', () => {
    expect(isValidId('abcDEF123_-x')).toBe(true)
    for (const bad of ['', 'short', 'abcDEF123_-xy', 'abcDEF123_-/', '../../../etc', 'abc.EF123_-x', 'abcDEF123 -x', undefined, 12, null]) {
      expect(isValidId(bad), String(bad)).toBe(false)
    }
  })
})
