import { defineConfig } from 'vitest/config'

// Power-loss tests need LazyFS and FUSE (scripts/setup-lazyfs.sh), so `npm test` does not run them.
export default defineConfig({
  test: {
    include: ['tests/power-loss/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000
  }
})
