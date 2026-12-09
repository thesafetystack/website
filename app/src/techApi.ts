// Loaders for the `#/techniques` files (techContracts.ts has the formats). Same pattern as api.ts:
// zod at the boundary through `getData`, one cached promise per file, a rejected promise evicted so
// that a retry re-fetches.
//
//   loadTechniques()           techniques.json       the view and the document page's section
//   loadTechRows(onProgress)   techs/<k>.json, all K chunks in parallel, aligned with loadDocs()
//   loadDocTechniques(id)      tdoc/<bucket>.json    the document page's "Safety techniques" section

import { DataError, clearPrefetches, getData, getValidatedData, loadCore, loadDocs } from './api'
import type { Core } from './contracts'
import type { TechInitial } from './initialSnapshots'
import { decodeTechInitial } from './initialSnapshots'
import type { DocTechRows, TechDetail, TechDocBucket, Techniques } from './techContracts'
import { TechDocBucketSchema, TechniquesSchema, decodeTechsChunk, parseTechsChunkWire } from './techContracts'
import { bucketOf } from './shard'

let techniquesPromise: Promise<Techniques> | null = null
let rowsPromise: Promise<DocTechRows[]> | null = null
let techInitialPromise: Promise<TechInitial | null> | null = null
const tdocBuckets = new Map<string, Promise<TechDocBucket>>()

type Progress = (loaded: number, total: number) => void
let rowsProgress: { loaded: number; total: number; listeners: Set<Progress> } | null = null

function evictOnReject<T>(p: Promise<T>, evict: () => void): Promise<T> {
  p.catch(() => evict())
  return p
}

export function loadTechniques(): Promise<Techniques> {
  if (!techniquesPromise) {
    techniquesPromise = evictOnReject(getData('techniques.json', TechniquesSchema), () => {
      techniquesPromise = null
    })
  }
  return techniquesPromise
}

function reloadTechniques(): Promise<Techniques> {
  techniquesPromise = evictOnReject(getData('techniques.json', TechniquesSchema, { cache: 'reload' }), () => {
    techniquesPromise = null
  })
  return techniquesPromise
}

/** Every document's technique rows, in the order of `loadDocs()` (index i belongs to docs[i]). All
 *  `techniques.json shards.techs` chunks are fetched in parallel; the chunk count must equal the docs
 *  chunk count of core.json and every id must equal the id of the document at the same position, or
 *  the load fails as `shape` (the two files come from different exports). */
export function loadTechRows(onProgress?: Progress): Promise<DocTechRows[]> {
  if (onProgress && rowsProgress) {
    rowsProgress.listeners.add(onProgress)
    onProgress(rowsProgress.loaded, rowsProgress.total)
  }
  if (!rowsPromise) {
    const progress = { loaded: 0, total: 0, listeners: new Set<Progress>(onProgress ? [onProgress] : []) }
    rowsProgress = progress
    const tell = () => progress.listeners.forEach((f) => f(progress.loaded, progress.total))
    const fetchAll = async (techniques: Techniques, docsShards: number, init?: RequestInit): Promise<DocTechRows[]> => {
      const total = techniques.shards.techs
      if (total !== docsShards) {
        throw new DataError('techniques.json', `${total} technique chunks, core.json has ${docsShards} docs chunks`, 'shape')
      }
      progress.loaded = 0
      progress.total = total
      tell()
      const [docs, chunks] = await Promise.all([
        loadDocs(),
        Promise.all(
          Array.from({ length: total }, async (_, k) => {
            const path = `techs/${k}.json`
            const wire = await getValidatedData(path, parseTechsChunkWire, init)
            if (wire.chunk !== k || wire.chunks !== total) {
              throw new DataError(path, `chunk ${wire.chunk} of ${wire.chunks}, expected ${k} of ${total}`, 'shape')
            }
            if (wire.techniques !== techniques.techniques.length) {
              throw new DataError(path, `${wire.techniques} techniques, techniques.json lists ${techniques.techniques.length}`, 'shape')
            }
            progress.loaded += 1
            tell()
            return decodeTechsChunk(wire)
          }),
        ),
      ])
      clearPrefetches('techs/')
      const ids = chunks.flatMap((c) => c.ids)
      if (ids.length !== docs.length) {
        throw new DataError('techs/', `${ids.length} documents, the document rows have ${docs.length}`, 'shape')
      }
      for (let i = 0; i < ids.length; i++) {
        if (ids[i] !== docs[i].id) {
          throw new DataError('techs/', `document ${i} is ${ids[i]}, the document rows have ${docs[i].id}`, 'shape')
        }
      }
      return chunks.flatMap((c) => c.rows)
    }
    const load = async (): Promise<DocTechRows[]> => {
      const [core, techniques] = await Promise.all([loadCore(), loadTechniques()])
      try {
        return await fetchAll(techniques, core.shards.docs)
      } catch (err) {
        if (
          err instanceof DataError &&
          err.kind === 'shape' &&
          /technique chunks|expected \d+ of|techniques, techniques\.json|documents, the document rows|document \d+ is/.test(
            err.message,
          )
        ) {
          clearPrefetches('techs/')
          const fresh = await reloadTechniques()
          return await fetchAll(fresh, core.shards.docs, { cache: 'reload' })
        }
        throw err
      }
    }
    const p = load()
    const done = () => {
      if (rowsProgress === progress) rowsProgress = null
    }
    p.then(done, done)
    rowsPromise = evictOnReject(p, () => {
      rowsPromise = null
    })
  }
  return rowsPromise
}

/** One document's technique annotation as released. An id its bucket does not hold, or a bucket file
 *  that does not exist, is a `not-found` DataError. */
export async function loadDocTechniques(id: string): Promise<TechDetail> {
  const techniques = await loadTechniques()
  const path = `tdoc/${bucketOf(id, techniques.shards.tdoc)}.json`
  let p = tdocBuckets.get(path)
  if (!p) {
    p = evictOnReject(getData(path, TechDocBucketSchema), () => tdocBuckets.delete(path))
    tdocBuckets.set(path, p)
  }
  const bucket = await p
  const detail = Object.prototype.hasOwnProperty.call(bucket, id) ? bucket[id] : undefined
  if (!detail) throw new DataError(path, `no document ${id}`, 'not-found')
  return detail
}

/** Optional precomputed Techniques snapshot (`tech-initial.json`) for instant first render while
 *  `docs/<k>.json` and `techs/<k>.json` load in the background. Returns `null` if unavailable. */
export function loadTechInitial(core: Core, techniques: Techniques): Promise<TechInitial | null> {
  if (!techInitialPromise) {
    techInitialPromise = getValidatedData('tech-initial.json', (raw) => {
      const decoded = decodeTechInitial(raw, core, techniques)
      return decoded ? { ok: true, data: decoded } : { ok: false, error: 'mismatch' }
    }).catch(() => null)
  }
  return techInitialPromise
}

/** Test seam: drops every cached promise of this file (api.ts `resetDataCache` covers the others). */
export function resetTechCache(): void {
  techniquesPromise = null
  rowsPromise = null
  rowsProgress = null
  techInitialPromise = null
  tdocBuckets.clear()
}
