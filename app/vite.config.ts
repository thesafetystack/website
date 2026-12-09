import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** Read `shards.docs` from `public/data/core.json` at build time when full data is present, so the
 *  browser can prefetch all docs chunks in parallel with `core.json` on a cold visit without guessing. */
function buildDocsShards(): number {
  const corePath = join(__dirname, 'public', 'data', 'core.json')
  if (!existsSync(corePath)) return 0
  try {
    const core = JSON.parse(readFileSync(corePath, 'utf-8')) as { shards?: { docs?: unknown } }
    const n = core?.shards?.docs
    return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

// base './': every asset and data URL in the build is relative, so the build works served from any
// path (a site root, a subdirectory, a plain local file server).
export default defineConfig({
  plugins: [react()],
  base: './',
  define: {
    'import.meta.env.VITE_DOCS_SHARDS': JSON.stringify(String(buildDocsShards())),
  },
})
