// The #/techniques contracts (src/techContracts.ts) and loaders (src/techApi.ts): the committed
// fixture parses, the refinements reject what the decoder could not decode, the packing is the
// export's, and the loaders check alignment with the document rows, evict failures and treat a
// missing bucket as not-found. `fetch` is stubbed as a static server over the fixture, as in
// api.test.ts.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DataError, resetDataCache } from '../src/api'
import { ExportSummarySchema } from '../src/contracts'
import { loadDocTechniques, loadTechRows, loadTechniques, resetTechCache } from '../src/techApi'
import {
  TECH_ROLES,
  TechDocBucketSchema,
  TechniquesSchema,
  TechsChunkWireSchema,
  decodeTechsChunk,
  packTechStrengths,
  parseTechsChunkWire,
  unpackTechStrengths,
} from '../src/techContracts'
import { bucketOf } from '../src/shard'
import { FIXTURE, docs } from './fixture'
import { groupingFile, techRows, techniques } from './techFixture'

const SPA_SHELL = '<!doctype html>\n<html><head><title>model explorer</title></head><body></body></html>'
const text = (rel: string) => readFileSync(join(FIXTURE, rel), 'utf-8')
const json = (rel: string) => JSON.parse(text(rel))

function respond(body: string, contentType = 'application/json'): Response {
  return new Response(body, { status: 200, headers: { 'content-type': contentType } })
}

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
        return respond(text(rel))
      } catch {
        return respond(SPA_SHELL, 'text/html')
      }
    }),
  )
  return { paths }
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetDataCache()
  resetTechCache()
})

describe('techniques.json', () => {
  it('parses, with the role order of the export and the grouping as a draft', () => {
    expect(techniques.roles).toEqual([...TECH_ROLES])
    expect(techniques.grouping.status).toBe('draft')
    // the version of the grouping file the repository ships (export/technique-groups-<version>.yaml)
    expect(techniques.grouping.version).toBe(groupingFile().version)
    expect(techniques.grouping.file).toBe(`technique-groups-${techniques.grouping.version}.yaml`)
    expect(techniques.grouping.for.version).toBe(techniques.taxonomy.version)
    expect(techniques.grouping.for.sha256).toBe(techniques.taxonomy.sha256)
    expect(techniques.kinds).toEqual(['intervention', 'monitoring', 'assessment'])
    expect(techniques.model_columns.families).toHaveLength(13)
    expect(techniques.model_columns.makers).toHaveLength(11)
  })

  it('rejects a technique in an unknown group, a kind mismatch, an empty group, a repeated column', () => {
    const base = json('techniques.json')
    const bad = (mutate: (t: typeof base) => void) => {
      const t = structuredClone(base)
      mutate(t)
      return TechniquesSchema.safeParse(t).success
    }
    expect(TechniquesSchema.safeParse(base).success).toBe(true)
    expect(bad((t) => (t.techniques[0].group = 'nowhere'))).toBe(false)
    expect(bad((t) => (t.techniques[0].kind = t.techniques[0].kind === 'monitoring' ? 'assessment' : 'monitoring'))).toBe(false)
    expect(bad((t) => (t.groups[1].family = 'nowhere'))).toBe(false)
    expect(bad((t) => (t.techniques = t.techniques.filter((x: { group: string }) => x.group !== t.groups[0].id)))).toBe(false)
    expect(bad((t) => t.model_columns.makers.push(t.model_columns.makers[0]))).toBe(false)
    expect(bad((t) => (t.roles = [...t.roles].reverse()))).toBe(false)
    expect(bad((t) => (t.extra = 1))).toBe(false)
  })
})

describe('techs/<k>.json', () => {
  it('decodes every row; packed strengths are the export’s digits', () => {
    const w = TechsChunkWireSchema.parse(json('techs/0.json'))
    const { ids, rows } = decodeTechsChunk(w)
    expect(ids).toHaveLength(w.n)
    expect(rows.flat()).toHaveLength(techniques.counts.technique_rows)
    const packed = packTechStrengths({ mentioned: 3, used: 2, critiqued: 4 })
    expect(packed).toBe(3 + 2 * 1000 + 4 * 10 ** 11)
    expect(unpackTechStrengths(packed)).toEqual({ mentioned: 3, used: 2, critiqued: 4 })
    const one = decodeTechsChunk(TechsChunkWireSchema.parse({ ...w, n: 1, ids: ['x'], t: [[5, packed, 1]] }))
    expect(one.rows[0]).toEqual([{ t: 5, mentioned: 3, used: 2, unverified: true }])
  })

  it('rejects a bad index, a bad digit, a row with no mention, a stray bit, a ragged row, a short column', () => {
    const w = json('techs/0.json')
    const at = (t: number[][]) => TechsChunkWireSchema.safeParse({ ...w, n: 1, ids: ['x'], t }).success
    expect(at([[0, 11, 0]])).toBe(true)
    expect(at([[w.techniques, 1, 0]])).toBe(false)
    expect(at([[0, 15, 0]])).toBe(false)
    expect(at([[0, 10, 0]])).toBe(false)
    expect(at([[0, 1, 2]])).toBe(false)
    expect(at([[0, 1]])).toBe(false)
    expect(TechsChunkWireSchema.safeParse({ ...w, ids: w.ids.slice(1) }).success).toBe(false)
    // parseTechsChunkWire enforces the same rules as TechsChunkWireSchema
    const fastAt = (t: unknown) => parseTechsChunkWire({ ...w, n: 1, ids: ['x'], t }).ok
    expect(parseTechsChunkWire(w).ok).toBe(true)
    expect(fastAt([[0, 11, 0]])).toBe(true)
    expect(fastAt([[w.techniques, 1, 0]])).toBe(false)
    expect(fastAt([[0, 15, 0]])).toBe(false)
    expect(fastAt([[0, 10, 0]])).toBe(false)
    expect(fastAt([[0, 1, 2]])).toBe(false)
    expect(fastAt([[0, 1]])).toBe(false)
    expect(parseTechsChunkWire({ ...w, extra: 1 }).ok).toBe(false)
    expect(parseTechsChunkWire({ ...w, ids: w.ids.slice(1) }).ok).toBe(false)
  })
})

describe('tdoc buckets and export-summary', () => {
  it('a bucket parses; a row with an unknown role, node kind or key does not', () => {
    const id = 'sg1cb4mm8k46d' // has a group-node row in this release
    const rel = `tdoc/${bucketOf(id, techniques.shards.tdoc)}.json`
    const bucket = TechDocBucketSchema.parse(json(rel))
    const rows = bucket[id].techniques ?? []
    expect(rows.some((r) => r.node === 'group')).toBe(true)
    const bad = (mutate: (row: Record<string, unknown>) => void) => {
      const raw = json(rel)
      mutate(raw[id].techniques[0])
      return TechDocBucketSchema.safeParse(raw).success
    }
    expect(bad(() => {})).toBe(true)
    expect(bad((r) => ((r.roles as Record<string, number>).usage_experience = 2))).toBe(false)
    expect(bad((r) => (r.node = 'other'))).toBe(false)
    expect(bad((r) => ((r.roles as Record<string, number>).used = 5))).toBe(false)
    expect(bad((r) => (r.kind = 'x'))).toBe(false)
  })

  it('the fixture summary carries the techniques block and still parses', () => {
    const s = ExportSummarySchema.parse(json('export-summary.json'))
    expect(s.techniques).toBeDefined()
    expect(s.files).toBeGreaterThan(0)
  })
})

describe('loaders', () => {
  it('loadTechRows: every chunk, aligned with loadDocs, with progress', async () => {
    const { paths } = serveFixture()
    const seen: [number, number][] = []
    const rows = await loadTechRows((l, t) => seen.push([l, t]))
    expect(rows).toEqual(techRows)
    expect(rows).toHaveLength(docs.length)
    expect(paths).toContain('techniques.json')
    expect(paths).toContain('techs/0.json')
    expect(seen[seen.length - 1]).toEqual([techniques.shards.techs, techniques.shards.techs])
  })

  it('loadTechRows fails as shape when the technique chunk lists other documents', async () => {
    const w = json('techs/0.json')
    const swapped = { ...w, ids: [w.ids[1], w.ids[0], ...w.ids.slice(2)] }
    serveFixture({ 'techs/0.json': () => respond(JSON.stringify(swapped)) })
    const err = await loadTechRows().catch((e) => e)
    expect(err).toBeInstanceOf(DataError)
    expect((err as DataError).kind).toBe('shape')
    expect(String(err)).toMatch(/document 0 is/)
  })

  it('a failed load is evicted, so the next call fetches again', async () => {
    let fail = true
    serveFixture({ 'techniques.json': () => (fail ? new Error('offline') : respond(text('techniques.json'))) })
    await expect(loadTechniques()).rejects.toBeInstanceOf(DataError)
    fail = false
    await expect(loadTechniques()).resolves.toMatchObject({ format: 'techniques-1' })
  })

  it('loadDocTechniques: a fixture document, and not-found for an unknown id or a missing bucket', async () => {
    serveFixture()
    const d = await loadDocTechniques(docs[0].id)
    expect(d.status).toMatch(/ok|empty|failed_permanent/)
    const unknown = await loadDocTechniques('snosuchdocxxx').catch((e) => e)
    expect(unknown).toBeInstanceOf(DataError)
    expect((unknown as DataError).notFound).toBe(true)
  })
})
