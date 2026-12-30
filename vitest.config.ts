import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [{ test: { name: 'recorder', include: ['test/recorder/**/*.test.ts'], environment: 'node' } }],
  },
})
