// Data loading. Static JSON under `public/data/`, validated with zod at the boundary. The pages are
// client-side joins over the same files, so there is one loader per file kind and every view shares
// the cached promise:
//
//   loadCore()            core.json            every route
//   loadDocs(onProgress)  docs/<k>.json, all K chunks in parallel, decoded into DocRow[]
//   loadDoc(id)           doc/<bucket>.json    the document page
//   loadAuthorDocs(name)  authors/<bucket>.json  the person page
//   loadVerify()          verify.json          the spot-check page
//
// Chunk and bucket counts come from core.json `shards`; the bucket of a key is shard.ts `bucketOf`.

import type { z } from 'zod'
import {
  AuthorBucketSchema,
  CoreSchema,
  DocBucketSchema,
  VerifySchema,
  decodeDocsChunk,
  parseDocsChunkWire,
} from './contracts'
import type { AuthorBucket, Core, DocBucket, DocDetail, DocRow, Verify } from './contracts'
import type { MatrixInitial } from './initialSnapshots'
import { decodeMatrixInitial } from './initialSnapshots'
import { bucketOf } from './shard'

const DATA_BASE = `${import.meta.env.BASE_URL}data/`
const SHARDS_KEY = 'tss-docs-shards'

export type DataErrorKind = 'not-found' | 'network' | 'shape'
export type Validator<T> = (raw: unknown) => { ok: true; data: T } | { ok: false; error: string }

export class DataError extends Error {
  constructor(
    readonly path: string,
    message: string,
    readonly kind: DataErrorKind = 'network',
  ) {
    super(`${path}: ${message}`)
    this.name = 'DataError'
  }

  /** True when the thing asked for is simply not there: the doc id in the URL is wrong, or the export
   *  did not cover it. Pages show "no such document" for this and the raw error for everything else. */
  get notFound(): boolean {
    return this.kind === 'not-found'
  }
}

/** True when a response body is an HTML document rather than the requested JSON.
 *
 *  This app is served as an SPA: `vite preview`, Cloudflare static assets and most dev servers answer
 *  an unknown path with `index.html` and HTTP 200 rather than 404. Without this check a missing bucket
 *  fails as `not JSON (SyntaxError: Unexpected token '<')`, which reads like a broken build instead of
 *  a wrong id. Checked on the content type first and the body second, because a bare file server may
 *  serve index.html with no content type at all. */
function looksLikeHtml(contentType: string | null, body: string): boolean {
  if (contentType && /^text\/html/i.test(contentType)) return true
  return /^\s*(<!doctype html|<html)/i.test(body)
}

// Raw responses prefetched at boot before `core.json` resolves (consumed once by `fetchJson`).
const prefetched = new Map<string, Promise<Response>>()

/** Start fetching a data file early so a subsequent `getData`/`getValidatedData` reuses the in-flight
 *  network request without waiting for an earlier waterfall step. */
export function prefetchData(path: string): void {
  if (prefetched.has(path)) return
  const p = fetch(`${DATA_BASE}${path}`)
  p.catch(() => {})
  prefetched.set(path, p)
}

/** Drop any unconsumed prefetches under a path prefix (e.g. if `core.shards.docs` shrank). */
export function clearPrefetches(prefix?: string): void {
  if (!prefix) {
    prefetched.clear()
    return
  }
  for (const k of prefetched.keys()) if (k.startsWith(prefix)) prefetched.delete(k)
}

/** True when the production build generated precomputed `matrix-initial.json` and `tech-initial.json`
 *  alongside `data/core.json`. False in tests and data-free dev builds so missing files are never fetched. */
export function hasInitialSnapshots(): boolean {
  return String(import.meta.env.VITE_HAS_INITIAL ?? '') === '1'
}

/** Known docs shard count for boot prefetching: build-time constant when data was bundled at build
 *  time, else last observed count in localStorage, else 1 (chunk 0 always exists). */
export function knownDocsShards(): number {
  const fromBuild = Number.parseInt(String(import.meta.env.VITE_DOCS_SHARDS ?? '0'), 10)
  if (Number.isSafeInteger(fromBuild) && fromBuild > 0) return fromBuild
  try {
    const stored = Number.parseInt(window.localStorage.getItem(SHARDS_KEY) ?? '', 10)
    if (Number.isSafeInteger(stored) && stored > 0) return stored
  } catch {
    // storage unavailable
  }
  return 1
}

function rememberDocsShards(n: number): void {
  try {
    window.localStorage.setItem(SHARDS_KEY, String(n))
  } catch {
    // storage unavailable
  }
}

async function fetchJson(path: string, init?: RequestInit): Promise<unknown> {
  let res: Response
  const usePrefetch = !init && prefetched.has(path)
  const pending = usePrefetch ? prefetched.get(path) : undefined
  if (usePrefetch) prefetched.delete(path)
  try {
    res = await (pending ?? (init ? fetch(`${DATA_BASE}${path}`, init) : fetch(`${DATA_BASE}${path}`)))
  } catch (e) {
    throw new DataError(path, `fetch failed (${String(e)})`, 'network')
  }
  if (!res.ok) {
    throw new DataError(path, `http ${res.status}`, res.status === 404 ? 'not-found' : 'network')
  }
  const text = await res.text()
  if (looksLikeHtml(res.headers.get('content-type'), text)) {
    // 200 + HTML on a data path means the SPA fallback answered: the file does not exist.
    throw new DataError(path, 'no such file (server returned the SPA shell)', 'not-found')
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new DataError(path, `not JSON (${String(e)})`, 'shape')
  }
}

/** Fetch one JSON file and validate it with a strict boundary validator. */
export async function getValidatedData<T>(path: string, validate: Validator<T>, init?: RequestInit): Promise<T> {
  const body = await fetchJson(path, init)
  const parsed = validate(body)
  if (!parsed.ok) {
    throw new DataError(path, parsed.error, 'shape')
  }
  return parsed.data
}

/** Fetch one JSON file and parse it with `schema`. A shape drift throws DataError with the zod
 *  message rather than surfacing later as a missing field. */
export async function getData<T>(
  path: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  init?: RequestInit,
): Promise<T> {
  const body = await fetchJson(path, init)
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    throw new DataError(path, parsed.error.issues.slice(0, 3).map(fmt).join('; '), 'shape')
  }
  return parsed.data
}

function fmt(i: z.ZodIssue): string {
  return `${i.path.join('.') || '<root>'} ${i.message}`
}

// Module-level promise cache: each file is loaded once per page load and shared by every view.
// Caching the promise (not the value) also de-duplicates concurrent first calls.
//
// A REJECTED promise is evicted (see `evictOnReject`): otherwise one transient failure is remembered
// for the lifetime of the tab and every later navigation replays the same error, with no way back
// short of a full reload. Eviction is what makes a retry (a re-render, a second visit to the route)
// actually re-fetch.
let corePromise: Promise<Core> | null = null
let docsPromise: Promise<DocRow[]> | null = null
let verifyPromise: Promise<Verify> | null = null
let matrixInitialPromise: Promise<MatrixInitial | null> | null = null
const docBuckets = new Map<string, Promise<DocBucket>>()
const authorBuckets = new Map<string, Promise<AuthorBucket>>()

/** Progress of the docs load in flight: chunks loaded so far and in all, and who wants to know. */
type Progress = (loaded: number, total: number) => void
let docsProgress: { loaded: number; total: number; listeners: Set<Progress> } | null = null

function evictOnReject<T>(p: Promise<T>, evict: () => void): Promise<T> {
  p.catch(() => evict())
  return p
}

function cachedIn<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key)
  if (!p) {
    p = evictOnReject(load(), () => cache.delete(key))
    cache.set(key, p)
  }
  return p
}

export function loadCore(): Promise<Core> {
  if (!corePromise) {
    corePromise = evictOnReject(
      getData('core.json', CoreSchema).then((c) => {
        rememberDocsShards(c.shards.docs)
        return c
      }),
      () => {
        corePromise = null
      },
    )
  }
  return corePromise
}

/** Force-reload `core.json` bypassing HTTP cache (used only if a cross-release cache mismatch occurs). */
export function reloadCore(): Promise<Core> {
  corePromise = evictOnReject(
    getData('core.json', CoreSchema, { cache: 'reload' }).then((c) => {
      rememberDocsShards(c.shards.docs)
      return c
    }),
    () => {
      corePromise = null
    },
  )
  return corePromise
}

/** The whole-corpus working set. All `core.shards.docs` chunks are fetched in parallel and decoded
 *  in chunk order; `onProgress(loaded, total)` is told about every chunk that arrives (immediately,
 *  with the current state, when a load is already in flight). A chunk that does not belong to this
 *  export, or a total that disagrees with `core.counts.docs`, fails as `shape`. */
export function loadDocs(onProgress?: Progress): Promise<DocRow[]> {
  if (onProgress && docsProgress) {
    docsProgress.listeners.add(onProgress)
    onProgress(docsProgress.loaded, docsProgress.total)
  }
  if (!docsPromise) {
    const progress = { loaded: 0, total: 0, listeners: new Set<Progress>(onProgress ? [onProgress] : []) }
    docsProgress = progress
    const tell = () => progress.listeners.forEach((f) => f(progress.loaded, progress.total))
    const fetchAll = async (core: Core, init?: RequestInit): Promise<DocRow[]> => {
      const total = core.shards.docs
      progress.loaded = 0
      progress.total = total
      tell()
      const chunks = await Promise.all(
        Array.from({ length: total }, async (_, k) => {
          const path = `docs/${k}.json`
          const wire = await getValidatedData(path, parseDocsChunkWire, init)
          if (wire.chunk !== k || wire.chunks !== total) {
            throw new DataError(path, `chunk ${wire.chunk} of ${wire.chunks}, expected ${k} of ${total}`, 'shape')
          }
          progress.loaded += 1
          tell()
          return decodeDocsChunk(wire)
        }),
      )
      clearPrefetches('docs/')
      const rows = chunks.flat()
      if (rows.length !== core.counts.docs) {
        throw new DataError('docs/', `${rows.length} rows, core.json counts ${core.counts.docs}`, 'shape')
      }
      return rows
    }
    const load = async (): Promise<DocRow[]> => {
      const core = await loadCore()
      try {
        return await fetchAll(core)
      } catch (err) {
        // Cross-release HTTP cache skew (e.g. cached core.json from last week + fresh docs chunks):
        // retry once bypassing the browser cache before surfacing the error.
        if (err instanceof DataError && err.kind === 'shape' && /expected \d+ of|rows, core\.json/.test(err.message)) {
          clearPrefetches('docs/')
          const freshCore = await reloadCore()
          return await fetchAll(freshCore, { cache: 'reload' })
        }
        throw err
      }
    }
    const p = load()
    p.then(
      () => {
        if (docsProgress === progress) docsProgress = null
      },
      () => {
        if (docsProgress === progress) docsProgress = null
      },
    )
    docsPromise = evictOnReject(p, () => {
      docsPromise = null
    })
  }
  return docsPromise
}

/** `#/verify` only: corpus-wide aggregates, so the spot-check page does not fetch 4,096 buckets. */
export function loadVerify(): Promise<Verify> {
  if (!verifyPromise) {
    verifyPromise = evictOnReject(getData('verify.json', VerifySchema), () => {
      verifyPromise = null
    })
  }
  return verifyPromise
}

/** One document's detail. Fetches (and caches) its bucket; an id the bucket does not hold, or a
 *  bucket file that does not exist, is a `not-found` DataError. */
export async function loadDoc(id: string): Promise<DocDetail> {
  const core = await loadCore()
  const path = `doc/${bucketOf(id, core.shards.detail)}.json`
  const bucket = await cachedIn(docBuckets, path, () => getData(path, DocBucketSchema))
  const detail = Object.prototype.hasOwnProperty.call(bucket, id) ? bucket[id] : undefined
  if (!detail) throw new DataError(path, `no document ${id}`, 'not-found')
  return detail
}

/** `#/person/:name` only: the ids of the documents whose full byline carries exactly this name, in
 *  doc_id order; [] when the name is in no byline. */
export async function loadAuthorDocs(name: string): Promise<string[]> {
  const core = await loadCore()
  const path = `authors/${bucketOf(name, core.shards.authors)}.json`
  const bucket = await cachedIn(authorBuckets, path, () => getData(path, AuthorBucketSchema))
  return Object.prototype.hasOwnProperty.call(bucket, name) ? bucket[name] : []
}

/** Optional precomputed Models snapshot (`matrix-initial.json`) for instant first render while
 *  `docs/<k>.json` downloads in the background. Returns `null` if unavailable or mismatched. */
export function loadMatrixInitial(core: Core): Promise<MatrixInitial | null> {
  if (!matrixInitialPromise) {
    matrixInitialPromise = fetchJson('matrix-initial.json')
      .then((raw) => decodeMatrixInitial(raw, core))
      .catch(() => null)
  }
  return matrixInitialPromise
}

/** Test seam and dev escape hatch: drops every cached promise so the next load refetches. */
export function resetDataCache(): void {
  corePromise = null
  docsPromise = null
  docsProgress = null
  verifyPromise = null
  matrixInitialPromise = null
  docBuckets.clear()
  authorBuckets.clear()
  prefetched.clear()
}
