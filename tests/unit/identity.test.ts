import { describe, expect, test } from 'vitest'
import { COLORS, NAMES, randomIdentity } from '../../client/src/lib/identity'

describe('identity', () => {
  test('picks a phonetic-alphabet name and a preset color, with a translucent highlight', () => {
    for (let i = 0; i < 200; i++) {
      const { name, color, colorLight } = randomIdentity()
      expect(NAMES).toContain(name)
      expect(COLORS).toContain(color)
      expect(colorLight).toBe(`${color}33`)
    }
  })

  test('every name and color can be chosen, including the ends of both lists', () => {
    expect(randomIdentity(() => 0)).toMatchObject({ name: 'Alfa', color: COLORS[0] })
    expect(randomIdentity(() => 0.9999)).toMatchObject({ name: 'Zulu', color: COLORS[COLORS.length - 1] })
  })
})
