// The loaders against a stubbed `fetch` that serves the committed fixture (export/fixture/) by path.
// What this pins down:
//
//  1. The app is served as an SPA, so an unknown data path comes back as `index.html` with HTTP 200,
//     not a 404. A missing bucket must therefore read as not-found, not as "not JSON".
//  2. The promise cache must not keep REJECTED promises: one failed load would otherwise poison the
//     route for the lifetime of the tab.
//  3. The chunked docs load: every chunk in parallel, decoded, checked against core.json, with
//     progress; the bucketed detail and author lookups, through the same bucket function as export.py.
//
// `fetch` is stubbed rather than mocked through a library: the surface under test is one function.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  DataError,
  getData,
  loadAuthorDocs,
  loadCore,
  loadDoc,
  loadDocs,
  loadVerify,
  prefetchData,
  resetDataCache,
} from '../src/api'
import { CoreSchema, DocBucketSchema, DocsChunkWireSchema, decodeDocsChunk } from '../src/contracts'
import { bucketOf } from '../src/shard'

const FIXTURE = join(__dirname, '..', '..', 'export', 'fixture')
const SPA_SHELL = '<!doctype html>\n<html><head><title>model explorer</title></head><body></body></html>'
const fixtureText = (rel: string) => readFileSync(join(FIXTURE, rel), 'utf-8')
const core = CoreSchema.parse(JSON.parse(fixtureText('core.json')))
// Bucket of a key at the fixture's shard counts (shard.ts is tested on its own in shard.test.ts).
const bucketFileOf = (id: string) => bucketOf(id, core.shards.detail)
const authorBucketOf = (name: string) => bucketOf(name, core.shards.authors)

function respond(body: string, init: { status?: number; contentType?: string | null } = {}): Response {
  const headers = new Headers()
  if (init.contentType !== null) headers.set('content-type', init.contentType ?? 'application/json')
  return new Response(body, { status: init.status ?? 200, headers })
}

/** Stub `fetch` with one queued reply per call, so a test can say "fail, then succeed". */
function queueFetch(...replies: (Response | Error)[]): { calls: () => number } {
  let i = 0
  const fn = vi.fn(async () => {
    const reply = replies[Math.min(i, replies.length - 1)]
    i += 1
    if (reply instanceof Error) throw reply
    return reply.clone()
  })
  vi.stubGlobal('fetch', fn)
  return { calls: () => fn.mock.calls.length }
}

/** Stub `fetch` as a static server over the fixture, with optional per-path overrides. A path the
 *  fixture does not hold gets the SPA shell with HTTP 200, as the real host answers. */
function serveFixture(override: Record<string, () => Response | Error> = {}): { paths: string[] } {
  const paths: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const rel = String(url).replace(/^.*?data\//, '')
      paths.push(rel)
      const o = override[rel]
      if (o) {
        const reply = o()
        if (reply instanceof Error) throw reply
        return reply
      }
      try {
        return respond(fixtureText(rel))
      } catch {
        return respond(SPA_SHELL, { contentType: 'text/html' })
      }
    }),
  )
  return { paths }
}

afterEach(() => {
  resetDataCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const Trivial = z.object({ ok: z.boolean() })

describe('getData error classification', () => {
  it('classifies a 404 as not-found', async () => {
    queueFetch(respond('nope', { status: 404, contentType: 'text/plain' }))
    const err = await getData('doc/fff.json', Trivial).catch((e) => e)
    expect(err).toBeInstanceOf(DataError)
    expect(err.kind).toBe('not-found')
    expect(err.notFound).toBe(true)
  })

  it('classifies the SPA fallback shell as not-found even though it is a 200', async () => {
    queueFetch(respond(SPA_SHELL, { contentType: 'text/html; charset=utf-8' }))
    const err = await getData('doc/fff.json', Trivial).catch((e) => e)
    expect(err.notFound).toBe(true)
    expect(String(err)).toContain('no such file')
    expect(String(err)).not.toContain('SyntaxError')
  })

  it('detects the shell by its body when the server sends no content type', async () => {
    queueFetch(respond(SPA_SHELL, { contentType: null }))
    const err = await getData('doc/fff.json', Trivial).catch((e) => e)
    expect(err.notFound).toBe(true)
  })

  it('classifies a 500 as network, not as a missing file', async () => {
    queueFetch(respond('boom', { status: 500, contentType: 'text/plain' }))
    const err = await getData('core.json', Trivial).catch((e) => e)
    expect(err.kind).toBe('network')
    expect(err.notFound).toBe(false)
  })

  it('classifies malformed JSON and schema drift as shape', async () => {
    queueFetch(respond('{not json'))
    expect((await getData('core.json', Trivial).catch((e) => e)).kind).toBe('shape')
    queueFetch(respond('{"ok":"yes"}'))
    const err = await getData('core.json', Trivial).catch((e) => e)
    expect(err.kind).toBe('shape')
    expect(String(err)).toContain('ok')
  })

  it('classifies a thrown fetch as network', async () => {
    queueFetch(new TypeError('Failed to fetch'))
    expect((await getData('core.json', Trivial).catch((e) => e)).kind).toBe('network')
  })

  it('parses a good body', async () => {
    queueFetch(respond('{"ok":true}'))
    expect(await getData('core.json', Trivial)).toEqual({ ok: true })
  })
})

describe('loadCore / loadVerify', () => {
  it('load and validate the fixture files', async () => {
    serveFixture()
    expect((await loadCore()).release.tag).toBe('release-2026-11-22')
    expect((await loadVerify()).totals.docs).toBe(core.counts.docs)
  })

  it('loadCore retries after a failure instead of replaying the error', async () => {
    const f = queueFetch(new TypeError('offline'), respond('{"ok":true}'))
    await expect(loadCore()).rejects.toBeInstanceOf(DataError)
    // The retry gets as far as the schema, which is enough to prove it refetched.
    await expect(loadCore()).rejects.toThrow(/release|counts|shards|vocab/)
    expect(f.calls()).toBe(2)
  })
})

describe('loadDocs', () => {
  const chunks = readdirSync(join(FIXTURE, 'docs')).filter((f) => f.endsWith('.json'))
  const expected = chunks
    .sort((a, b) => parseInt(a) - parseInt(b))
    .flatMap((f) => decodeDocsChunk(DocsChunkWireSchema.parse(JSON.parse(fixtureText(`docs/${f}`)))))

  it('fetches core.json, then every chunk, and decodes them in order', async () => {
    const { paths } = serveFixture()
    const rows = await loadDocs()
    expect(rows).toEqual(expected)
    expect(rows.length).toBe(core.counts.docs)
    expect(paths).toEqual(['core.json', ...chunks.map((f) => `docs/${f}`)])
  })

  it('reports progress per chunk, also to a caller that joins a load in flight', async () => {
    serveFixture()
    const first: [number, number][] = []
    const second: [number, number][] = []
    const a = loadDocs((loaded, total) => first.push([loaded, total]))
    const b = loadDocs((loaded, total) => second.push([loaded, total]))
    await Promise.all([a, b])
    const K = core.shards.docs
    expect(first[first.length - 1]).toEqual([K, K])
    expect(second[second.length - 1]).toEqual([K, K])
    // the starter hears once the chunk count is known; the joiner at once, before core.json arrived
    expect(first[0]).toEqual([0, K])
    expect(second[0]).toEqual([0, 0])
    expect(first.map(([loaded]) => loaded)).toEqual(Array.from({ length: K + 1 }, (_, i) => i))
  })

  it('still caches a SUCCESSFUL load, and de-duplicates concurrent first calls', async () => {
    const { paths } = serveFixture()
    const [a, b] = await Promise.all([loadDocs(), loadDocs()])
    expect(a).toBe(b)
    await loadDocs()
    expect(paths.filter((p) => p.startsWith('docs/')).length).toBe(core.shards.docs)
  })

  it('resetDataCache drops a good promise too', async () => {
    const { paths } = serveFixture()
    await loadDocs()
    resetDataCache()
    await loadDocs()
    expect(paths.filter((p) => p === 'docs/0.json').length).toBe(2)
  })

  it('retries after a failed chunk instead of replaying the error', async () => {
    let failures = 1
    const { paths } = serveFixture({
      'docs/0.json': () =>
        failures-- > 0 ? respond('boom', { status: 500, contentType: 'text/plain' }) : respond(fixtureText('docs/0.json')),
    })
    await expect(loadDocs()).rejects.toHaveProperty('kind', 'network')
    await expect(loadDocs()).resolves.toEqual(expected)
    expect(paths.filter((p) => p === 'docs/0.json').length).toBe(2)
  })

  it('rejects a chunk that is not a docs chunk, or does not belong to this export', async () => {
    serveFixture({ 'docs/0.json': () => respond('[{"id":"x"}]') })
    expect((await loadDocs().catch((e) => e)).kind).toBe('shape')
    resetDataCache()
    const wrong = { ...JSON.parse(fixtureText('docs/0.json')), chunks: core.shards.docs + 1 }
    serveFixture({ 'docs/0.json': () => respond(JSON.stringify(wrong)) })
    const err = await loadDocs().catch((e) => e)
    expect(err.kind).toBe('shape')
    expect(String(err)).toContain('expected 0 of')
  })

  it('rejects a row total that disagrees with core.json', async () => {
    const bumped = { ...core, counts: { ...core.counts, docs: core.counts.docs + 1 } }
    serveFixture({ 'core.json': () => respond(JSON.stringify(bumped)) })
    const err = await loadDocs().catch((e) => e)
    expect(err.kind).toBe('shape')
    expect(String(err)).toContain('rows')
  })

  it('reuses prefetched chunk responses without fetching them twice', async () => {
    const { paths } = serveFixture()
    prefetchData('docs/0.json')
    const rows = await loadDocs()
    expect(rows).toEqual(expected)
    expect(paths.filter((p) => p === 'docs/0.json')).toHaveLength(1)
  })

  it('recovers once from a cross-release cache mismatch between core.json and docs chunks', async () => {
    let coreCalls = 0
    const staleCore = { ...core, counts: { ...core.counts, docs: core.counts.docs + 1 } }
    serveFixture({
      'core.json': () => {
        coreCalls += 1
        return respond(JSON.stringify(coreCalls === 1 ? staleCore : core))
      },
    })
    const rows = await loadDocs()
    expect(rows).toEqual(expected)
    expect(coreCalls).toBe(2)
  })
})

describe('loadDoc', () => {
  const buckets = readdirSync(join(FIXTURE, 'doc')).filter((f) => f.endsWith('.json'))
  const [bucketFile] = buckets
  const [id, detail] = Object.entries(DocBucketSchema.parse(JSON.parse(fixtureText(`doc/${bucketFile}`))))[0]

  it('finds a document in its bucket', async () => {
    const { paths } = serveFixture()
    expect(await loadDoc(id)).toEqual(detail)
    expect(paths).toEqual(['core.json', `doc/${bucketFile}`])
  })

  it('an id the bucket does not hold is not-found', async () => {
    serveFixture()
    // an id that is not in the fixture but hashes to a bucket file that exists
    const sibling = (() => {
      for (let i = 0; i < 1e6; i++) {
        const cand = `s${i.toString(36).padStart(12, '0')}`
        if (cand !== id && buckets.includes(`${bucketFileOf(cand)}.json`)) return cand
      }
      throw new Error('no sibling id found')
    })()
    const err = await loadDoc(sibling).catch((e) => e)
    expect(err).toBeInstanceOf(DataError)
    expect(err.notFound).toBe(true)
    expect(String(err)).toContain(`no document ${sibling}`)
  })

  it('a bucket file that does not exist (SPA shell) is not-found, and is retried later', async () => {
    const { paths } = serveFixture()
    const missing = (() => {
      for (let i = 0; i < 1e6; i++) {
        const cand = `s${i.toString(36).padStart(12, '0')}`
        if (!buckets.includes(`${bucketFileOf(cand)}.json`)) return cand
      }
      throw new Error('no id with a missing bucket')
    })()
    await expect(loadDoc(missing)).rejects.toHaveProperty('kind', 'not-found')
    await expect(loadDoc(missing)).rejects.toHaveProperty('kind', 'not-found')
    expect(paths.filter((p) => p === `doc/${bucketFileOf(missing)}.json`).length).toBe(2)
  })

  it('caches a bucket: a second document of the same bucket costs no fetch', async () => {
    const { paths } = serveFixture()
    await loadDoc(id)
    await loadDoc(id)
    expect(paths.filter((p) => p.startsWith('doc/')).length).toBe(1)
  })
})

describe('loadAuthorDocs', () => {
  const authorBuckets = readdirSync(join(FIXTURE, 'authors')).filter((f) => f.endsWith('.json'))
  const index: Record<string, string[]> = Object.assign(
    {},
    ...authorBuckets.map((f) => JSON.parse(fixtureText(`authors/${f}`))),
  )
  const [name, ids] = Object.entries(index).find(([, v]) => v.length >= 2) as [string, string[]]

  it('returns the documents of a name from its bucket', async () => {
    serveFixture()
    expect(await loadAuthorDocs(name)).toEqual(ids)
  })

  it('returns [] for a name in no byline whose bucket exists', async () => {
    serveFixture()
    const absent = (() => {
      for (let i = 0; i < 1e6; i++) {
        const cand = `Nobody ${i}`
        if (!(cand in index) && authorBuckets.includes(`${authorBucketOf(cand)}.json`)) return cand
      }
      throw new Error('no absent name found')
    })()
    expect(await loadAuthorDocs(absent)).toEqual([])
  })

  it('a missing bucket file is not-found', async () => {
    serveFixture()
    const absent = (() => {
      for (let i = 0; i < 1e6; i++) {
        const cand = `Nobody ${i}`
        if (!authorBuckets.includes(`${authorBucketOf(cand)}.json`)) return cand
      }
      throw new Error('no name with a missing bucket')
    })()
    await expect(loadAuthorDocs(absent)).rejects.toHaveProperty('kind', 'not-found')
  })
})
