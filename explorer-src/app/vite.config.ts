import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { CoreSchema, decodeDocsChunk, parseDocsChunkWire } from './src/contracts'
import { encodeMatrixInitial, encodeTechInitial } from './src/initialSnapshots'
import { TechniquesSchema, decodeTechsChunk, parseTechsChunkWire } from './src/techContracts'
import { buildVocabIndex } from './src/vocab'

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

/** Generate `dist/data/matrix-initial.json` and `dist/data/tech-initial.json` from `public/data/`
 *  using the app's exact aggregation code so `#/` and `#/techniques` paint immediately on cold visits. */
function precomputeInitialSnapshotsPlugin(enabled: boolean) {
  return {
    name: 'precompute-initial-snapshots',
    transformIndexHtml() {
      if (!enabled) return []
      // Start fetching the route's precomputed snapshot in <head> alongside core.json and the JS
      // bundle, saving ~40-50 ms of cold-load waterfall before main.tsx runs.
      const code =
        "(function(){var h=location.hash.replace(/^#\\/?/,'').split('?')[0];" +
        "var files=!h?['data/matrix-initial.json']:h==='techniques'?['data/techniques.json','data/tech-initial.json']:[];" +
        "for(var i=0;i<files.length;i++){var l=document.createElement('link');l.rel='preload';l.as='fetch';l.crossOrigin='anonymous';l.href=files[i];document.head.appendChild(l);}})();"
      return [{ tag: 'script', children: code, injectTo: 'head' as const }]
    },
    closeBundle() {
      if (!enabled) return
      const dataIn = join(__dirname, 'public', 'data')
      const dataOut = join(__dirname, 'dist', 'data')
      const coreFile = join(dataIn, 'core.json')
      if (!existsSync(coreFile)) return

      const core = CoreSchema.parse(JSON.parse(readFileSync(coreFile, 'utf-8')))
      const docs = []
      for (let k = 0; k < core.shards.docs; k++) {
        const raw = JSON.parse(readFileSync(join(dataIn, 'docs', `${k}.json`), 'utf-8'))
        const parsed = parseDocsChunkWire(raw)
        if (!parsed.ok) throw new Error(`precompute docs/${k}.json: ${parsed.error}`)
        docs.push(...decodeDocsChunk(parsed.data))
      }
      const vocab = buildVocabIndex(core)
      mkdirSync(dataOut, { recursive: true })
      const matrixWire = encodeMatrixInitial(core, docs, vocab)
      writeFileSync(join(dataOut, 'matrix-initial.json'), JSON.stringify(matrixWire))

      const techFile = join(dataIn, 'techniques.json')
      if (existsSync(techFile)) {
        const techniques = TechniquesSchema.parse(JSON.parse(readFileSync(techFile, 'utf-8')))
        const techRows = []
        for (let k = 0; k < techniques.shards.techs; k++) {
          const raw = JSON.parse(readFileSync(join(dataIn, 'techs', `${k}.json`), 'utf-8'))
          const parsed = parseTechsChunkWire(raw)
          if (!parsed.ok) throw new Error(`precompute techs/${k}.json: ${parsed.error}`)
          techRows.push(...decodeTechsChunk(parsed.data).rows)
        }
        const techWire = encodeTechInitial(core, docs, techRows, techniques, vocab)
        writeFileSync(join(dataOut, 'tech-initial.json'), JSON.stringify(techWire))
      }
    },
  }
}

const docsShards = buildDocsShards()
const hasInitial = docsShards > 0

// base './': every asset and data URL in the build is relative, so the build works served from any
// path (a site root, a subdirectory, a plain local file server).
export default defineConfig({
  plugins: [react(), precomputeInitialSnapshotsPlugin(hasInitial)],
  base: './',
  define: {
    'import.meta.env.VITE_DOCS_SHARDS': JSON.stringify(String(docsShards)),
    'import.meta.env.VITE_HAS_INITIAL': JSON.stringify(hasInitial ? '1' : '0'),
  },
})
