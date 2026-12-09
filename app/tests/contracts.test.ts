// The contracts are only worth anything if they are checked against REAL export output, so these tests
// parse the committed fixture (export/fixture/, 20 documents of the public release written by
// `export.py --fixture`) rather than hand-written objects. Every file is parsed with its schema, and
// what the compact files say is re-derived from the details they were built from: a schema or an
// encoder that drifts from export.py turns this red.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AuthorBucketSchema,
  CoreSchema,
  DocBucketSchema,
  DocRowSchema,
  DocsChunkWireSchema,
  ExportSummarySchema,
  FLAG_BITS,
  FLAG_KINDS,
  VerifySchema,
  decodeDocsChunk,
  flagKind,
  flagNode,
  packStrengths,
  parseDocsChunkWire,
  unpackStrengths,
} from '../src/contracts'
import type { DocDetail, DocRow } from '../src/contracts'
import { ROLES, ROLE_BY_CODE, ROLE_CLUSTER, ROLE_CODE, ROLE_PRECEDENCE } from '../src/palette'
import { docInOrg, docOrgs, docOrgsWithBasis, orgBases, orgClosure, orgColumnResolver } from '../src/rollup'
import { bucketOf } from '../src/shard'

const FIXTURE = join(__dirname, '..', '..', 'export', 'fixture')
const readJson = (...p: string[]): unknown => JSON.parse(readFileSync(join(FIXTURE, ...p), 'utf-8'))
const jsonFiles = (dir: string) =>
  readdirSync(join(FIXTURE, dir))
    .filter((f) => f.endsWith('.json'))
    .sort()

const core = CoreSchema.parse(readJson('core.json'))
const chunkFiles = jsonFiles('docs')
const wires = chunkFiles.map((f) => DocsChunkWireSchema.parse(readJson('docs', f)))
const rows: DocRow[] = wires.flatMap(decodeDocsChunk)
const detailFiles = jsonFiles('doc')
const details = new Map<string, DocDetail>()
const detailBucketOf = new Map<string, string>()
for (const f of detailFiles) {
  for (const [id, detail] of Object.entries(DocBucketSchema.parse(readJson('doc', f)))) {
    details.set(id, detail)
    detailBucketOf.set(id, f.replace(/\.json$/, ''))
  }
}
const authorFiles = jsonFiles('authors')
const verify = VerifySchema.parse(readJson('verify.json'))
const detailOf = (id: string): DocDetail => {
  const d = details.get(id)
  if (!d) throw new Error(`no detail for ${id}`)
  return d
}

/** The fixture's documents and what each was picked for (export.py `fixture_criteria`). */
const PICKS = {
  manyModels: 's0156s3wvbxtc', // 20+ models, variants, subsumed / matcher_fp flags, 3+ affiliation orgs
  extraModels: 's0cnakb7fmngb', // extra models with and without node_id, bib_only flag
  refinedNode: 's00tfnc81yjeq', // node_id != matched_node_id
  notFound: 's008jm8xtfzmh', // not_found flag
  yearOnly: 's16pact3wv21s', // year_inferred date, a malformed flag
  unflaggedZero: 's007ezr9e45et', // an all-zero candidate no flag names
  standIn: 'scn091mpb1e5w', // provenance override (a Claude stand-in)
  emptyRoles: 's00964dp0w5g4', // roles empty, no candidates; forum post
  onlyRejected: 's002jdfjm1k5j', // only all-zero candidates
  rolesFailed: 's9710zjwcdf0j', // model_roles failed_permanent
  matcherFailed: 'sg1cb4mm8k46d', // roles ok, name matcher failed
  undated: 's01p2pa38v5dp', // no date, lab-blog organisation, no authors
  cardOrg: 's05syb9m5ra6v', // organisation from a card page
  subUnitOrg: 's0c08vy0xx2mp', // deepmind channel: counts under the Google column
  safetyOrg: 's01a0b3qjftvp', // an AI-safety organisation column
  companyOrg: 's001jbmrg8nn6', // an organisation under "Other companies"
  nullTitle: 's1ghy9300znvn', // NULL title, no doc_type
  coAuthor: 's7b1621sgc6zn', // shares an author with companyOrg
  bareFlag: 's1a65pqs1mw6d', // a documented kind written without its colon (kind other)
  twoChannelOrgs: 's839gz2yfr46z', // collected from metr_blog and redwood_blog
} as const

describe('the fixture', () => {
  it('holds the documents it was drawn for', () => {
    expect(rows.map((r) => r.id).sort()).toEqual([...new Set(Object.values(PICKS))].sort())
  })

  it('every file parses with its schema', () => {
    expect(chunkFiles.length).toBe(core.shards.docs)
    for (const f of authorFiles) AuthorBucketSchema.parse(readJson('authors', f))
    const summary = ExportSummarySchema.parse(readJson('export-summary.json'))
    // the #/techniques files (tests/techapi.test.ts checks their content) are output files too
    const techFiles = summary.techniques ? ['techniques.json', ...jsonFiles('techs'), ...jsonFiles('tdoc')] : []
    const all = ['core.json', 'verify.json', ...[chunkFiles, detailFiles, authorFiles, techFiles].flat()]
    expect(summary.files).toBe(chunkFiles.length + detailFiles.length + authorFiles.length + 2 + techFiles.length)
    expect(all.length).toBe(summary.files)
    expect(summary.counts).toEqual(core.counts)
    expect(summary.shards).toEqual(core.shards)
  })
})

describe('core.json', () => {
  it('carries the release facts', () => {
    expect(core.release.tag).toBe('release-2026-11-22')
    expect(core.release.id).toBe('2026-11-22')
    expect(core.release.documents).toBe(43826)
    expect(core.release.taxonomies).toEqual({ models: '1.1.0', orgs: '0.2.2' })
    expect(core.release.dataset_url).toContain('/datasets/thesafetystack/the-safety-stack/')
    expect(core.release.dataset_url).toContain(core.release.tag)
    expect(core.release.annotator).toBe('gpt-6-luna')
    expect(core.shards).toEqual({ docs: 1, detail: 4096, authors: 128 })
  })

  it('agrees with palette.ts on the role axis', () => {
    // The export and palette.ts each define the role codes, clusters and ranks, and the packed
    // strengths of docs/<k>.json use this order as their digit order. Drift would silently recolour
    // the UI or move strengths to the wrong role, so the fixture is the referee.
    expect(core.roles.map((r) => r.key)).toEqual([...ROLES])
    for (const r of core.roles) {
      expect(ROLE_CODE[r.key as never], r.key).toBe(r.code)
      expect(ROLE_CLUSTER[r.key as never], r.key).toBe(r.cluster)
      expect(ROLE_PRECEDENCE[r.rank], r.key).toBe(r.key)
    }
  })

  it('carries the whole catalogue', () => {
    expect(Object.keys(core.vocab).length).toBe(1877)
    const gpt4 = core.vocab['gpt-4']
    expect(gpt4?.kind).toBe('model')
    expect(gpt4?.maker).toContain('openai')
  })

  it('the catalogue is closed under parents and holds every node the documents name', () => {
    for (const node of Object.values(core.vocab)) {
      if (node.parent) expect(core.vocab[node.parent], `parent of ${node.id}`).toBeDefined()
      for (const org of [...node.maker, ...(node.lab ? [node.lab] : [])]) {
        expect(core.orgs[org], `maker/lab ${org} of ${node.id}`).toBeDefined()
      }
    }
    const named = new Set<string>()
    for (const row of rows) for (const n of [...Object.keys(row.r), ...Object.keys(row.v ?? {})]) named.add(n)
    for (const d of details.values()) {
      for (const n of d.roles.zero ?? []) named.add(n)
      for (const m of d.roles.models ?? []) if (m.matched_node_id) named.add(m.matched_node_id)
      for (const e of d.roles.extra_models ?? []) if (e.node_id) named.add(e.node_id)
      for (const n of Object.keys(d.matches?.nodes ?? {})) named.add(n)
    }
    for (const n of named) expect(core.vocab[n], n).toBeDefined()
  })

  it('the organisations are closed under parents and cover every reference', () => {
    for (const [id, org] of Object.entries(core.orgs)) {
      if (org.parent) expect(core.orgs[org.parent], `parent of ${id}`).toBeDefined()
    }
    for (const row of rows) for (const o of docOrgs(row)) expect(core.orgs[o], `${row.id} → ${o}`).toBeDefined()
    for (const o of Object.values(core.channel_orgs.mapped)) expect(core.orgs[o], o).toBeDefined()
    for (const col of core.org_columns) if (col.org) expect(core.orgs[col.org], col.key).toBeDefined()
  })

  it('carries the channel table', () => {
    expect(core.channel_orgs.mapped.openai_blog).toBe('openai')
    expect(core.channel_orgs.mapped.deepmind_cards).toBe('deepmind')
    expect(core.channel_orgs.no_org).toContain('arxiv')
    for (const ch of core.channel_orgs.no_org) expect(core.channel_orgs.mapped[ch]).toBeUndefined()
  })

  it('counts agree with the rows and details', () => {
    const all = [...details.values()]
    const c = core.counts
    expect(c.docs).toBe(rows.length)
    expect(c.with_models).toBe(rows.filter((r) => Object.keys(r.r).length > 0).length)
    expect(c.model_rows).toBe(all.reduce((s, d) => s + (d.roles.models?.length ?? 0), 0))
    expect(c.zero_rows).toBe(all.reduce((s, d) => s + (d.roles.zero?.length ?? 0), 0))
    expect(c.docs_with_zero_rows).toBe(all.filter((d) => d.roles.zero?.length).length)
    expect(c.nodes_with_docs).toBe(new Set(rows.flatMap((r) => Object.keys(r.r))).size)
    expect(c.with_org).toBe(rows.filter((r) => docOrgs(r).length > 0).length)
    expect(c.with_channel_org).toBe(rows.filter((r) => r.oc.length > 0).length)
    expect(c.with_affiliation_org).toBe(rows.filter((r) => r.oa.length > 0).length)
    expect(c.with_variants).toBe(all.filter((d) => d.roles.variant_models?.length).length)
    expect(c.variant_rows).toBe(all.reduce((s, d) => s + (d.roles.variant_models?.length ?? 0), 0))
    expect(c.extra_rows).toBe(all.reduce((s, d) => s + (d.roles.extra_models?.length ?? 0), 0))
    expect(c.with_flags).toBe(all.filter((d) => d.roles.flags?.length).length)
    expect(c.roles_ok).toBe(all.filter((d) => d.roles.status === 'ok').length)
    expect(c.roles_empty).toBe(all.filter((d) => d.roles.status === 'empty').length)
    expect(c.roles_failed).toBe(all.filter((d) => d.roles.status === 'failed_permanent').length)
    expect(c.roles_ok + c.roles_empty + c.roles_failed).toBe(c.docs)
  })

  describe('organisation columns', () => {
    const frontierTops = new Set<string>()
    for (const [id, org] of Object.entries(core.orgs)) {
      if (!org.tags.includes('frontier-lab')) continue
      let top = id
      while (core.orgs[top].parent) top = core.orgs[top].parent as string
      frontierTops.add(top)
    }

    it('one column per frontier lab, at its top-level organisation', () => {
      const lab = core.org_columns.filter((c) => c.kind === 'frontier-lab')
      expect(new Set(lab.map((c) => c.org))).toEqual(frontierTops)
      expect(frontierTops).toEqual(new Set(['alibaba', 'anthropic', 'deepseek', 'google', 'meta', 'openai', 'xai']))
      expect(core.org_columns.find((c) => c.key === 'google')?.rule).toContain('Google DeepMind')
    })

    it('AI-safety columns only for tagged organisations with documents; then aggregates, then none', () => {
      const kinds = core.org_columns.map((c) => c.kind)
      expect(kinds.indexOf('ai-safety-org')).toBeGreaterThan(kinds.lastIndexOf('frontier-lab'))
      expect(kinds.slice(-4)).toEqual(['aggregate', 'aggregate', 'aggregate', 'none'])
      for (const c of core.org_columns.filter((x) => x.kind === 'ai-safety-org')) {
        expect(core.orgs[c.org as string].tags, c.key).toContain('ai-safety-org')
        expect(c.docs, c.key).toBeGreaterThan(0)
      }
      for (const kind of ['frontier-lab', 'ai-safety-org'] as const) {
        const docs = core.org_columns.filter((c) => c.kind === kind).map((c) => c.docs)
        expect(docs, `${kind} ordered by document count`).toEqual([...docs].sort((a, b) => b - a))
      }
    })

    it('rollup.orgColumnResolver re-derives every column count', () => {
      const columnsOf = orgColumnResolver(core)
      const counts = new Map<string, number>()
      for (const row of rows) for (const k of columnsOf(row)) counts.set(k, (counts.get(k) ?? 0) + 1)
      for (const c of core.org_columns) expect(counts.get(c.key) ?? 0, c.key).toBe(c.docs)
      // and each fixture pick lands where it was picked for
      const get = (id: string) => columnsOf(rows.find((r) => r.id === id) as DocRow)
      expect(get(PICKS.subUnitOrg)).toEqual(['google'])
      expect(get(PICKS.companyOrg)).toContain('_companies')
      expect(get(PICKS.nullTitle)).toEqual(['_none'])
      expect(core.org_columns.find((c) => c.kind === 'ai-safety-org')).toBeDefined()
    })
  })

  it('rejects an invented field rather than ignoring it', () => {
    const raw = readJson('core.json') as Record<string, unknown>
    expect(CoreSchema.safeParse({ ...raw, extra: 1 }).success).toBe(false)
    expect(CoreSchema.safeParse({ ...raw, counts: { ...core.counts, surprise: 1 } }).success).toBe(false)
  })
})

describe('docs/<k>.json', () => {
  it('decodes into rows the in-memory schema accepts, in doc_id order', () => {
    expect(rows.length).toBe(core.counts.docs)
    for (const row of rows) DocRowSchema.parse(row)
    const ids = rows.map((r) => r.id)
    expect(ids).toEqual([...ids].sort())
    wires.forEach((w, k) => {
      expect(w.chunk).toBe(k)
      expect(w.chunks).toBe(core.shards.docs)
    })
  })

  it('packs roles by the two-letter codes palette.ts knows, mentioned on every node', () => {
    let seen = 0
    for (const row of rows) {
      for (const [node, packed] of Object.entries(row.r)) {
        // the counting rule: a node is in `r` only at mentioned >= 1
        expect(packed.mn, `${row.id}/${node}`).toBeGreaterThanOrEqual(1)
        for (const [code, strength] of Object.entries(packed)) {
          expect(ROLE_BY_CODE[code], `unknown role code ${code}`).toBeDefined()
          expect(strength).toBeGreaterThanOrEqual(1)
          expect(strength).toBeLessThanOrEqual(4)
          seen++
        }
      }
    }
    expect(seen, 'fixture must exercise the roles path').toBeGreaterThan(0)
  })

  it('packed strengths round-trip', () => {
    for (const row of rows) {
      for (const packed of [...Object.values(row.r), ...Object.values(row.v ?? {})]) {
        expect(unpackStrengths(packStrengths(packed))).toEqual(packed)
      }
    }
    expect(unpackStrengths(4000000021)).toEqual({ mn: 1, cw: 2, in: 4 })
  })

  it('r re-derives from the detail models[] rows', () => {
    for (const row of rows) {
      const expected: Record<string, Record<string, number>> = {}
      for (const m of detailOf(row.id).roles.models ?? []) {
        const acc = (expected[m.node_id] ??= {})
        for (const [role, s] of Object.entries(m.roles)) {
          const code = ROLE_CODE[role as never]
          if (s > (acc[code] ?? 0)) acc[code] = s
        }
      }
      expect(row.r, row.id).toEqual(expected)
    }
  })

  it('v re-derives from the detail variant rows (max per base), and is absent when empty', () => {
    const withVariants = rows.filter((r) => r.v)
    expect(withVariants.length, 'fixture must exercise the variant path').toBeGreaterThan(0)
    for (const row of rows) {
      const expected: Record<string, Record<string, number>> = {}
      for (const vm of detailOf(row.id).roles.variant_models ?? []) {
        const acc = (expected[vm.base_node_id] ??= {})
        for (const [role, s] of Object.entries(vm.roles)) {
          const code = ROLE_CODE[role as never]
          if (s > (acc[code] ?? 0)) acc[code] = s
        }
      }
      const nonEmpty = Object.fromEntries(Object.entries(expected).filter(([, r]) => Object.keys(r).length))
      if (Object.keys(nonEmpty).length === 0) expect('v' in row, row.id).toBe(false)
      else expect(row.v, row.id).toEqual(nonEmpty)
      for (const node of Object.keys(row.v ?? {})) expect(core.vocab[node], `variant base ${node}`).toBeDefined()
    }
  })

  it('the bibliographic fields agree with the detail', () => {
    for (const row of rows) {
      const m = detailOf(row.id).meta
      expect(row.t).toBe(m.title ?? '')
      expect(row.a).toEqual(m.authors.slice(0, 6))
      expect(row.an).toBe(m.authors.length)
      expect(row.ty).toBe(m.doc_type)
      expect(row.ch).toBe(m.channel)
      expect(row.dk).toBe(detailOf(row.id).roles.doc_kind)
      const d =
        m.published_precision === 'day'
          ? m.published_date
          : m.published_precision === 'year_inferred'
            ? (m.published_date as string).slice(0, 4)
            : null
      expect(row.d, row.id).toBe(d)
    }
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.get(PICKS.nullTitle)?.t).toBe('')
    expect(detailOf(PICKS.nullTitle).meta.title).toBeNull()
    expect(byId.get(PICKS.yearOnly)?.d).toMatch(/^\d{4}$/)
    expect(byId.get(PICKS.undated)?.d).toBeNull()
    expect(byId.get(PICKS.undated)?.an).toBe(0)
  })

  it('flag kinds: a documented prefix includes its colon; a flag names its second field', () => {
    // the same cases as export.py check_flag_rules
    const cases: [string, string, string | null][] = [
      ['subsumed:llama:llama-3.2-11b-vision', 'subsumed', 'llama'],
      ['bib_only:bert', 'bib_only', 'bert'],
      ['subsumed', 'other', null],
      ['mentioned:gpt', 'other', 'gpt'],
      ['other:gpt', 'other', 'gpt'],
      ['not_found:', 'not_found', null],
    ]
    for (const [flag, kind, node] of cases) {
      expect(flagKind(flag), flag).toBe(kind)
      expect(flagNode(flag), flag).toBe(node)
    }
    // and the fixture carries a bare kind, so the export's `fl` bits test the same rule
    const bare = detailOf(PICKS.bareFlag).roles.flags ?? []
    expect(bare.some((f) => (FLAG_KINDS as string[]).includes(f))).toBe(true)
    expect((rows.find((r) => r.id === PICKS.bareFlag) as DocRow).fl & FLAG_BITS.other).toBe(FLAG_BITS.other)
  })

  it('fl re-derives from the detail flags', () => {
    const kinds = new Set<string>()
    for (const row of rows) {
      let fl = 0
      for (const f of detailOf(row.id).roles.flags ?? []) {
        fl |= FLAG_BITS[flagKind(f)]
        kinds.add(flagKind(f))
      }
      expect(row.fl, row.id).toBe(fl)
    }
    expect(kinds, 'fixture must carry every flag kind').toEqual(new Set(FLAG_KINDS))
  })

  it('oc re-derives from the channels and the channel table, anchor channel first', () => {
    const mapped = core.channel_orgs.mapped
    for (const row of rows) {
      const m = detailOf(row.id).meta
      const expected = [...new Set([m.channel, ...m.channels].filter((c) => c in mapped).map((c) => mapped[c]))]
      expect(row.oc, row.id).toEqual(expected)
    }
    const two = rows.find((r) => r.id === PICKS.twoChannelOrgs) as DocRow
    expect(two.oc).toEqual(['metr', 'redwood'])
    expect(detailOf(two.id).meta.orgs).toEqual([
      { org: 'metr', basis: 'channel' },
      { org: 'redwood', basis: 'channel' },
    ])
    // a document counts under every organisation it has
    expect(orgColumnResolver(core)(two)).toEqual(expect.arrayContaining(['metr', 'redwood']))
    expect(rows.filter((r) => r.oc.length > 1).map((r) => r.id)).toEqual([PICKS.twoChannelOrgs])
  })

  it('oc / oa agree with the detail organisations, basis by basis', () => {
    let channel = 0
    let affiliation = 0
    for (const row of rows) {
      const orgs = detailOf(row.id).meta.orgs
      expect(docOrgsWithBasis(row), row.id).toEqual(orgs.map(({ org, basis }) => ({ org, basis })))
      for (const o of orgs) {
        // An affiliation organisation shows the byline string it rests on; a channel one has none.
        if (o.basis === 'affiliation') {
          expect(o.surface, `${row.id}/${o.org}`).toBeTruthy()
          affiliation++
        } else {
          expect(o.surface, `${row.id}/${o.org}`).toBeUndefined()
          channel++
        }
      }
    }
    expect(channel).toBeGreaterThan(0)
    expect(affiliation).toBeGreaterThan(0)
  })

  describe('the wire schema refuses what it cannot decode', () => {
    const good = readJson('docs', chunkFiles[0]) as { tables: Record<string, string[]>; cols: Record<string, unknown[]> }
    const withCol = (name: string, value: unknown[]) => ({ ...good, cols: { ...good.cols, [name]: value } })

    it('accepts the fixture chunk', () => {
      expect(DocsChunkWireSchema.safeParse(good).success).toBe(true)
    })

    it('rejects a column of the wrong length', () => {
      expect(DocsChunkWireSchema.safeParse(withCol('t', good.cols.t.slice(1))).success).toBe(false)
    })

    it('rejects an index outside its table', () => {
      const oc = good.cols.oc.map((x) => [...(x as number[])])
      oc[0] = [good.tables.org.length]
      expect(DocsChunkWireSchema.safeParse(withCol('oc', oc)).success).toBe(false)
      const ty = [...good.cols.ty]
      ty[0] = good.tables.ty.length
      expect(DocsChunkWireSchema.safeParse(withCol('ty', ty)).success).toBe(false)
      const r = good.cols.r.map((x) => [...(x as number[])])
      const i = r.findIndex((x) => x.length > 0)
      r[i][0] = good.tables.node.length
      expect(DocsChunkWireSchema.safeParse(withCol('r', r)).success).toBe(false)
    })

    it('rejects a strength above 4 or an odd pair list', () => {
      const r = good.cols.r.map((x) => [...(x as number[])])
      const i = r.findIndex((x) => x.length > 0)
      r[i][1] = 5
      expect(DocsChunkWireSchema.safeParse(withCol('r', r)).success).toBe(false)
      r[i] = [0]
      expect(DocsChunkWireSchema.safeParse(withCol('r', r)).success).toBe(false)
    })

    it('rejects an invented key', () => {
      expect(DocsChunkWireSchema.safeParse({ ...good, extra: 1 }).success).toBe(false)
      expect(DocsChunkWireSchema.safeParse(withCol('m', good.cols.t)).success).toBe(false)
    })

    it('parseDocsChunkWire matches DocsChunkWireSchema on valid and malformed chunks', () => {
      const checkBoth = (candidate: unknown, want: boolean) => {
        expect(DocsChunkWireSchema.safeParse(candidate).success).toBe(want)
        expect(parseDocsChunkWire(candidate).ok).toBe(want)
      }
      checkBoth(good, true)
      checkBoth(null, false)
      checkBoth([], false)
      checkBoth({ ...good, extra: 1 }, false)
      checkBoth({ ...good, format: 'docs-2' }, false)
      checkBoth({ ...good, chunks: 0 }, false)
      checkBoth({ ...good, tables: { ...good.tables, extra: [] } }, false)
      checkBoth(withCol('m', good.cols.t), false)
      checkBoth(withCol('t', good.cols.t.slice(1)), false)
      const oc = good.cols.oc.map((x) => [...(x as number[])])
      oc[0] = [good.tables.org.length]
      checkBoth(withCol('oc', oc), false)
      const ty = [...good.cols.ty]
      ty[0] = good.tables.ty.length
      checkBoth(withCol('ty', ty), false)
      const fl = [...(good.cols.fl as number[])]
      fl[0] = 32
      checkBoth(withCol('fl', fl), false)
      const r = good.cols.r.map((x) => [...(x as number[])])
      const i = r.findIndex((x) => x.length > 0)
      r[i][0] = good.tables.node.length
      checkBoth(withCol('r', r), false)
      r[i] = [0, 5]
      checkBoth(withCol('r', r), false)
      r[i] = [0]
      checkBoth(withCol('r', r), false)
    })
  })
})

describe('rollup organisation helpers', () => {
  // No document of this release has both a channel and an affiliation organisation (affiliations
  // run on papers, the mapped channels are blogs and card pages), so the union rule is pinned on a
  // hand-built row as well as on the fixture.
  const row: DocRow = { ...rows[0], oc: ['openai', 'anthropic'], oa: ['mit', 'openai', 'mit'] }

  it('docOrgs: channel organisations first, then affiliations, deduplicated', () => {
    expect(docOrgs(row)).toEqual(['openai', 'anthropic', 'mit'])
    expect(docOrgs({ ...row, oc: [], oa: [] })).toEqual([])
  })

  it('docOrgsWithBasis: one entry per organisation and basis', () => {
    expect(docOrgsWithBasis(row)).toEqual([
      { org: 'openai', basis: 'channel' },
      { org: 'anthropic', basis: 'channel' },
      { org: 'mit', basis: 'affiliation' },
      { org: 'openai', basis: 'affiliation' },
    ])
  })

  it('orgBases and docInOrg read every own-publication organisation, not only the first', () => {
    const closure = orgClosure(core)
    const two = rows.find((r) => r.id === PICKS.twoChannelOrgs) as DocRow
    expect(orgBases(two, 'redwood', closure)).toEqual({ channel: true, affiliation: false })
    expect(orgBases(two, 'metr', closure)).toEqual({ channel: true, affiliation: false })
    expect(docInOrg(two, 'redwood', closure)).toBe(true)
    expect(docInOrg(two, 'openai', closure)).toBe(false)
  })

  it('docOrgs is the deduplicated docOrgsWithBasis on every fixture row', () => {
    for (const r of rows) expect(docOrgs(r)).toEqual([...new Set(docOrgsWithBasis(r).map((o) => o.org))])
  })
})

describe('doc/<bucket>.json', () => {
  it('every document is in the bucket its id hashes to, and every row has a detail', () => {
    expect(new Set(details.keys())).toEqual(new Set(rows.map((r) => r.id)))
    for (const [id, bucket] of detailBucketOf) expect(bucketOf(id, core.shards.detail), id).toBe(bucket)
    for (const [id, d] of details) expect(d.meta.id).toBe(id)
  })

  it('separates graded rows from all-zero candidates', () => {
    for (const row of rows) {
      const roles = detailOf(row.id).roles
      // An all-zero row is a candidate the annotator rejected: never in the compact row's roles.
      for (const node of roles.zero ?? []) {
        if (!(roles.models ?? []).some((m) => m.node_id === node)) expect(row.r[node], `${row.id}/${node}`).toBeUndefined()
      }
      for (const m of roles.models ?? []) {
        expect(m.roles.mentioned, `${row.id}/${m.node_id}`).toBeGreaterThanOrEqual(1)
        if (m.matched_node_id) expect(m.matched_node_id).not.toBe(m.node_id)
      }
    }
    expect(detailOf(PICKS.onlyRejected).roles.zero?.length).toBeGreaterThan(0)
    expect(rows.find((r) => r.id === PICKS.onlyRejected)?.r).toEqual({})
    expect(detailOf(PICKS.refinedNode).roles.models?.some((m) => m.matched_node_id)).toBe(true)
  })

  it('keeps the statuses, the stand-in and the failures as released', () => {
    expect(detailOf(PICKS.emptyRoles).roles.status).toBe('empty')
    const failed = detailOf(PICKS.rolesFailed).roles
    expect(failed.status).toBe('failed_permanent')
    expect(failed.models).toBeNull()
    expect(failed.error_class).toBeTruthy()
    const standIn = detailOf(PICKS.standIn).roles
    expect(standIn.provenance).toBe('override')
    expect(standIn.annotator).not.toBe(core.release.annotator)
    expect(detailOf(PICKS.matcherFailed).matches?.status).toBe('failed_permanent')
    const extras = detailOf(PICKS.extraModels).roles.extra_models ?? []
    expect(extras.some((e) => e.node_id)).toBe(true)
    expect(extras.some((e) => !e.node_id)).toBe(true)
  })

  it('name-matcher hits are distinct surfaces with positive counts', () => {
    let surfaces = 0
    for (const d of details.values()) {
      for (const [node, per] of Object.entries(d.matches?.nodes ?? {})) {
        for (const list of [per.strong, per.weak]) {
          expect(new Set(list.map(([s]) => s)).size, `${d.meta.id}/${node}`).toBe(list.length)
          surfaces += list.length
        }
      }
    }
    expect(surfaces).toBeGreaterThan(0)
  })

  it('rejects an invented field rather than ignoring it', () => {
    const [id, d] = [...details][0]
    expect(DocBucketSchema.safeParse({ [id]: { ...d, context: 'x' } }).success).toBe(false)
    expect(DocBucketSchema.safeParse({ [id]: { ...d, meta: { ...d.meta, org: null } } }).success).toBe(false)
  })
})

describe('authors/<bucket>.json', () => {
  const index = new Map<string, string[]>()
  const bucketOfName = new Map<string, string>()
  for (const f of authorFiles) {
    for (const [name, ids] of Object.entries(AuthorBucketSchema.parse(readJson('authors', f)))) {
      index.set(name, ids)
      bucketOfName.set(name, f.replace(/\.json$/, ''))
    }
  }

  it('indexes the FULL bylines, not the truncated `a`', () => {
    const rebuilt = new Map<string, string[]>()
    for (const id of [...details.keys()].sort()) {
      for (const name of detailOf(id).meta.authors) {
        const list = rebuilt.get(name) ?? []
        if (list[list.length - 1] !== id) list.push(id)
        rebuilt.set(name, list)
      }
    }
    expect([...index.keys()].sort()).toEqual([...rebuilt.keys()].sort())
    for (const [name, ids] of rebuilt) expect(index.get(name), name).toEqual(ids)
    expect(rows.some((r) => r.an > r.a.length), 'fixture must exercise the truncation').toBe(true)
  })

  it('every name is in the bucket it hashes to, and the count agrees with core.json', () => {
    for (const [name, bucket] of bucketOfName) expect(bucketOf(name, core.shards.authors), name).toBe(bucket)
    expect(index.size).toBe(core.counts.authors)
    expect([...index.values()].some((ids) => ids.length >= 2), 'fixture must hold a co-author pair').toBe(true)
  })
})

describe('verify.json', () => {
  const all = [...details.values()]

  it('totals agree with core.json', () => {
    const c = core.counts
    expect(verify.totals).toMatchObject({
      docs: c.docs,
      roles_ok: c.roles_ok,
      roles_empty: c.roles_empty,
      roles_failed: c.roles_failed,
      model_rows: c.model_rows,
      zero_rows: c.zero_rows,
      docs_with_zero_rows: c.docs_with_zero_rows,
      docs_with_flags: c.with_flags,
      variant_rows: c.variant_rows,
      extra_rows: c.extra_rows,
    })
  })

  it('flag kinds re-derive from the detail flags', () => {
    const tally: Record<string, number> = Object.fromEntries(FLAG_KINDS.map((k) => [k, 0]))
    for (const d of all) for (const f of d.roles.flags ?? []) tally[flagKind(f)] += 1
    expect(verify.flag_kinds).toEqual(tally)
    expect(verify.totals.flags).toBe(Object.values(tally).reduce((a, b) => a + b, 0))
  })

  it('rejected-candidate rows per node re-derive from the details', () => {
    // documented kinds naming the node (by_flag columns) and flags of any prefix naming it (FORMAT.md)
    const named = (d: DocDetail, node: string) =>
      new Set((d.roles.flags ?? []).filter((f) => flagKind(f) !== 'other' && flagNode(f) === node).map(flagKind))
    const naming = (d: DocDetail, node: string) => (d.roles.flags ?? []).filter((f) => flagNode(f) === node).length
    const zero = new Map<string, number>()
    const rowsOf = new Map<string, number>()
    let unflagged = 0
    let multi = 0
    const irregular = new Set<string>()
    for (const d of all) {
      for (const m of d.roles.models ?? []) rowsOf.set(m.node_id, (rowsOf.get(m.node_id) ?? 0) + 1)
      for (const n of d.roles.zero ?? []) {
        rowsOf.set(n, (rowsOf.get(n) ?? 0) + 1)
        zero.set(n, (zero.get(n) ?? 0) + 1)
        const k = naming(d, n)
        if (k === 0) unflagged++
        if (k > 1) multi++
        if (k !== 1) irregular.add(d.meta.id)
      }
    }
    expect(verify.totals.zero_rows_unflagged).toBe(unflagged)
    expect(verify.totals.zero_rows_multi_flagged).toBe(multi)
    expect(verify.totals.docs_with_irregular_zero_rows).toBe(irregular.size)
    expect(verify.totals.zero_rows_unflagged).toBeGreaterThan(0)
    const expectedTop = [...zero].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 60)
    expect(verify.rejected_nodes.map((n) => [n.node, n.zero_rows])).toEqual(expectedTop)
    for (const n of verify.rejected_nodes) {
      expect(n.rows, n.node).toBe(rowsOf.get(n.node))
      const byFlag: Record<string, number> = { subsumed: 0, bib_only: 0, matcher_fp: 0, not_found: 0, none: 0 }
      for (const d of all) {
        for (const z of d.roles.zero ?? []) {
          if (z !== n.node) continue
          const kinds = named(d, z)
          if (kinds.size === 0) byFlag.none += 1
          for (const k of kinds) byFlag[k] += 1
        }
      }
      expect(n.by_flag, n.node).toEqual(byFlag)
    }
  })

  it('annotators and provenance re-derive, and the stand-in is visible', () => {
    const by = (key: 'annotator' | 'provenance') => {
      const out: Record<string, number> = {}
      for (const d of all) out[String(d.roles[key])] = (out[String(d.roles[key])] ?? 0) + 1
      return out
    }
    expect(verify.annotators).toEqual(by('annotator'))
    expect(verify.provenance).toEqual(by('provenance'))
    expect(verify.provenance.override).toBeGreaterThan(0)
  })

  it("carries the release's quality table with the models row", () => {
    expect(verify.quality.filter((q) => q.judgement.startsWith('Models:')).length).toBe(1)
  })

  it('rejects an invented field rather than ignoring it', () => {
    expect(VerifySchema.safeParse({ ...verify, extra: true }).success).toBe(false)
    expect(VerifySchema.safeParse({ ...verify, totals: { ...verify.totals, repairs: 0 } }).success).toBe(false)
  })
})
