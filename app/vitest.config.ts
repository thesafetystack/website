import { defineConfig } from 'vitest/config'

// Node environment only: the suite is contracts-against-fixture plus pure palette functions
// (DESIGN §7 — no e2e, no mocks). Fixture files are read from disk, so no jsdom is needed.
export default defineConfig({
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
})
