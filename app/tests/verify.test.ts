// The spot-check page (`#/verify`): its counting (verifyStats.ts), the sampler (sampler.ts) and the
// page itself, against the committed fixture (export/fixture/, 18 documents of release 2026-11-22).
//
// Fixture facts used below:
//   channels: openalex 7, semantic_scholar 5, and one document each on lesswrong, far_ai_blog,
//   anthropic_alignment_blog, openai_cards, deepmind_cards and links_url
//   flag kinds by document (`fl` bits): subsumed 12, matcher_fp 10, bib_only 8, not_found 2
//   (s008jm8xtfzmh, s05syb9m5ra6v), other 1 (s16pact3wv21s); three documents carry no flag
//   documents with model roles: 14 (s002jdfjm1k5j, s00964dp0w5g4, s1ghy9300znvn and s9710zjwcdf0j
//   have none)
//   highest strength on a model, own rows only: 4 on eight documents, 3 on four, 2 on two

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { VerifyView } from '../src/VerifyPage'
import type { DocRow } from '../src/contracts'
import {
  DEFAULT_SAMPLER,
  decodeSamplerState,
  encodeSamplerState,
  hasModelRoles,
  hashSeed,
  matchesSampler,
  matchingDocs,
  maxRoleStrength,
  mulberry32,
  nextSeed,
  sampleSeeded,
  samplerFromHash,
  samplerHash,
} from '../src/sampler'
import type { SamplerState } from '../src/sampler'
import { crossCheck, docsWithFlags, flagKindDocs, isModelsQualityRow, pct, rankedCounts } from '../src/verifyStats'
import { core, docs, synthRow, verify } from './fixture'

const state = (over: Partial<SamplerState>): SamplerState => ({ ...DEFAULT_SAMPLER, ...over })
const match = (over: Partial<SamplerState>): DocRow[] => matchingDocs(docs, state(over))
const ids = (rows: readonly DocRow[]) => rows.map((d) => d.id)

describe('spot-check counts (fixture)', () => {
  it('recounts the documents per flag kind from the rows', () => {
    expect(flagKindDocs(docs)).toEqual({ subsumed: 13, bib_only: 9, matcher_fp: 11, not_found: 2, other: 2 })
    expect(docsWithFlags(docs)).toBe(16)
  })

  it('agrees with the exported totals, and says so when it does not', () => {
    expect(crossCheck(verify, docs)).toEqual([])
    expect(verify.totals.docs_with_flags).toBe(docsWithFlags(docs))
    expect(core.counts.with_flags).toBe(docsWithFlags(docs))
    const drifted = structuredClone(verify)
    drifted.totals.docs_with_flags += 1
    expect(crossCheck(drifted, docs)).toEqual([{ what: 'documents with flags', exported: 17, recounted: 16 }])
    expect(crossCheck(verify, docs.slice(1))).toEqual([
      { what: 'documents', exported: 20, recounted: 19 },
      ...(docs[0].fl !== 0 ? [{ what: 'documents with flags', exported: 16, recounted: 15 }] : []),
    ])
  })

  it('flag occurrences in verify.json are at least the documents carrying each kind', () => {
    const byDoc = flagKindDocs(docs)
    for (const [k, n] of Object.entries(byDoc)) expect(verify.flag_kinds[k as keyof typeof byDoc], k).toBeGreaterThanOrEqual(n)
  })

  it('finds the model-roles row of the quality table', () => {
    const rows = verify.quality.filter(isModelsQualityRow)
    expect(rows).toHaveLength(1)
    expect(rows[0].judgement).toMatch(/^Models:/)
  })

  it('ranks a {value: count} map by count then name, and formats shares', () => {
    expect(rankedCounts({ b: 2, a: 2, c: 5 })).toEqual([
      { node: 'c', count: 5 },
      { node: 'a', count: 2 },
      { node: 'b', count: 2 },
    ])
    expect(rankedCounts(verify.annotators)[0]).toEqual({ node: 'gpt-6-luna', count: 18 })
    expect(pct(1, 3)).toBe('33.3%')
    expect(pct(1, 0)).toBe('—')
  })
})

describe('sampler predicate (fixture)', () => {
  it('matches everything when no clause is set', () => {
    expect(match({})).toHaveLength(20)
  })

  it('filters by channel exactly', () => {
    expect(match({ channel: 'openalex' })).toHaveLength(7)
    expect(match({ channel: 'semantic_scholar' })).toHaveLength(6)
    expect(ids(match({ channel: 'openai_cards' }))).toEqual(['s05syb9m5ra6v'])
    expect(match({ channel: 'cards' })).toHaveLength(0)
    expect(match({ channel: 'no-such-channel' })).toHaveLength(0)
  })

  it('filters by flag kind on the rows’ flag bits', () => {
    expect(ids(match({ flagKind: 'not_found' }))).toEqual(['s008jm8xtfzmh', 's05syb9m5ra6v'])
    // s1a65pqs1mw6d carries a bare `subsumed` (no colon): kind other, besides its `subsumed:` flags
    expect(ids(match({ flagKind: 'other' }))).toEqual(['s16pact3wv21s', 's1a65pqs1mw6d'])
    expect(match({ flagKind: 'subsumed' })).toHaveLength(13)
    expect(match({ flagKind: 'bib_only' })).toHaveLength(9)
  })

  it('is inclusive at the strength threshold', () => {
    expect(match({ minStrength: 1 })).toHaveLength(16)
    expect(match({ minStrength: 2 })).toHaveLength(15)
    expect(match({ minStrength: 3 })).toHaveLength(13)
    expect(match({ minStrength: 4 })).toHaveLength(9)
    expect(ids(match({ minStrength: 3 }))).toContain('s01a0b3qjftvp') // its maximum is 3
    expect(ids(match({ minStrength: 4 }))).not.toContain('s01a0b3qjftvp')
  })

  it('ANDs its clauses', () => {
    expect(ids(match({ channel: 'semantic_scholar', flagKind: 'matcher_fp' }))).toEqual([
      's00tfnc81yjeq',
      's0156s3wvbxtc',
      's1a65pqs1mw6d',
      'scn091mpb1e5w',
      'sg1cb4mm8k46d',
    ])
    expect(ids(match({ channel: 'semantic_scholar', flagKind: 'matcher_fp', minStrength: 4 }))).toEqual([
      's0156s3wvbxtc',
      's1a65pqs1mw6d',
      'scn091mpb1e5w',
    ])
    expect(match({ channel: 'lesswrong', flagKind: 'subsumed' })).toHaveLength(0)
  })

  it('separates documents with model roles from those without', () => {
    expect(match({ models: 'with' })).toHaveLength(16)
    expect(core.counts.with_models).toBe(16)
    expect(ids(match({ models: 'without' }))).toEqual(['s002jdfjm1k5j', 's00964dp0w5g4', 's1ghy9300znvn', 's9710zjwcdf0j'])
  })

  it('folds variant rows into the model-roles and strength tests only when asked', () => {
    const r = synthRow({ r: { 'gpt-4': { mn: 1 } }, v: { 'llama-2': { mn: 4, bo: 4 } } })
    expect(maxRoleStrength(r, false)).toBe(1)
    expect(maxRoleStrength(r, true)).toBe(4)
    expect(matchesSampler(r, state({ minStrength: 4 }))).toBe(false)
    expect(matchesSampler(r, state({ minStrength: 4, includeVariants: true }))).toBe(true)
    const variantOnly = synthRow({ v: { 'llama-2': { mn: 2 } } })
    expect(hasModelRoles(variantOnly, false)).toBe(false)
    expect(hasModelRoles(variantOnly, true)).toBe(true)
    expect(matchesSampler(variantOnly, state({ models: 'with' }))).toBe(false)
    expect(matchesSampler(variantOnly, state({ models: 'with', includeVariants: true }))).toBe(true)
  })

  it('ignores role codes this build does not know rather than counting them', () => {
    expect(maxRoleStrength(synthRow({ r: { 'gpt-4': { zz: 4 } } }), false)).toBe(0)
  })
})

// --- the seeded draw -------------------------------------------------------------------------------

describe('seeded sampling', () => {
  const items = Array.from({ length: 50 }, (_, i) => `d${i}`)

  it('is a pure function of (items, n, seed)', () => {
    expect(sampleSeeded(items, 5, 'abc')).toEqual(sampleSeeded(items, 5, 'abc'))
    expect(sampleSeeded(items, 5, 'abc')).not.toEqual(sampleSeeded(items, 5, 'abd'))
  })

  it('reproduces a pinned draw — the regression pin on the seeding', () => {
    // If the hash, the PRNG or the shuffle changes, every shared /verify link silently starts
    // showing different documents. That is the failure this vector exists to make loud.
    expect(sampleSeeded(items, 5, '1')).toEqual(['d5', 'd18', 'd1', 'd15', 'd28'])
    expect(sampleSeeded(items, 5, 'llama-audit')).toEqual(['d26', 'd33', 'd39', 'd37', 'd29'])
    expect(hashSeed('1')).toBe(1986881138)
    expect(hashSeed('')).toBe(167010153)
  })

  it('draws without replacement and stays inside the population', () => {
    const drawn = sampleSeeded(items, 20, 'x')
    expect(new Set(drawn).size).toBe(20)
    for (const d of drawn) expect(items).toContain(d)
  })

  it('clamps to the population and handles degenerate sizes', () => {
    expect(sampleSeeded(items, 999, 'x')).toHaveLength(50)
    expect(sampleSeeded(items, 0, 'x')).toEqual([])
    expect(sampleSeeded(items, -3, 'x')).toEqual([])
    expect(sampleSeeded([], 5, 'x')).toEqual([])
  })

  it('actually depends on the seed across many seeds', () => {
    // A seeding bug that drops the seed on the floor passes "same seed → same draw" trivially.
    const firsts = new Set(Array.from({ length: 40 }, (_, i) => sampleSeeded(items, 1, `s${i}`)[0]))
    expect(firsts.size).toBeGreaterThan(15)
  })

  it('produces uniform-ish values in [0,1)', () => {
    const rnd = mulberry32(hashSeed('uniformity'))
    let min = 1
    let max = 0
    let sum = 0
    const n = 20000
    for (let i = 0; i < n; i++) {
      const v = rnd()
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
      if (v < min) min = v
      if (v > max) max = v
      sum += v
    }
    expect(sum / n).toBeGreaterThan(0.48)
    expect(sum / n).toBeLessThan(0.52)
    expect(min).toBeLessThan(0.001)
    expect(max).toBeGreaterThan(0.999)
  })

  it('walks a deterministic seed chain instead of a clock', () => {
    expect(nextSeed('1')).toBe(nextSeed('1'))
    expect(nextSeed('1')).not.toBe('1')
    expect(nextSeed('1')).toBe('7ud1ck')
    // Two clicks of "draw again" from the default seed, reproducible for anyone with the link.
    expect([nextSeed('1'), nextSeed(nextSeed('1'))]).toEqual(['7ud1ck', 'elvyro'])
  })

  it('has no clock or global randomness in the module', () => {
    // Call sites, not mentions: the module's own docstring explains why Math.random is absent.
    const src = readFileSync(join(__dirname, '..', 'src', 'sampler.ts'), 'utf-8')
    expect(src).not.toMatch(/Math\.random\s*\(/)
    expect(src).not.toMatch(/Date\.now\s*\(|new Date\s*\(/)
  })
})

// --- URL state -------------------------------------------------------------------------------------

describe('sampler state in the hash', () => {
  it('round-trips every clause', () => {
    const s = state({
      seed: 'abc',
      n: 25,
      models: 'without',
      flagKind: 'not_found',
      minStrength: 3,
      channel: 'openai_cards',
      includeVariants: true,
    })
    expect(decodeSamplerState(encodeSamplerState(s))).toEqual(s)
    expect(samplerFromHash(samplerHash(s))).toEqual(s)
  })

  it('emits only what differs from the defaults', () => {
    expect(encodeSamplerState(DEFAULT_SAMPLER)).toBe('s=1')
    expect(encodeSamplerState(state({ minStrength: 3 }))).toBe('s=1;m=3')
    expect(samplerHash(state({ seed: 'q', channel: 'openalex' }))).toBe('#/verify/s=q;c=openalex')
  })

  it('keeps the letters of earlier links: g=g / g=u, and ignores the dropped repair clause', () => {
    expect(encodeSamplerState(state({ models: 'with' }))).toBe('s=1;g=g')
    expect(decodeSamplerState('s=1;g=u;r=quote_unverified')).toEqual(state({ models: 'without' }))
  })

  it('survives the route the shared router parses', () => {
    expect(samplerFromHash('#/verify')).toEqual(DEFAULT_SAMPLER)
    expect(samplerFromHash('#/verify/')).toEqual(DEFAULT_SAMPLER)
    expect(samplerFromHash('#/docs')).toEqual(DEFAULT_SAMPLER)
    expect(samplerFromHash('')).toEqual(DEFAULT_SAMPLER)
  })

  it('ignores junk instead of failing the link', () => {
    expect(decodeSamplerState('s=7;zzz=1;g=nonsense;m=9;n=0;c=;f=no_such_kind')).toEqual(state({ seed: '7' }))
    expect(decodeSamplerState('s=%E0%A4%A;m=2')).toEqual(state({ minStrength: 2 }))
    expect(decodeSamplerState('')).toEqual(DEFAULT_SAMPLER)
    expect(decodeSamplerState('=5')).toEqual(DEFAULT_SAMPLER)
  })

  it('percent-encodes a value that would otherwise split the segment', () => {
    const s = state({ channel: 'a/b', seed: 'x y' })
    expect(encodeSamplerState(s)).toBe('s=x%20y;c=a%2Fb')
    expect(samplerFromHash(samplerHash(s))).toEqual(s)
  })
})

// --- the page ----------------------------------------------------------------------------------------

describe('spot-check page render', () => {
  const html = renderToStaticMarkup(createElement(VerifyView, { core, verify, docs, docsError: null }))
  const pending = renderToStaticMarkup(createElement(VerifyView, { core, verify, docs: null, docsError: null }))

  it('renders against the fixture without touching window or the network, with one heading', () => {
    expect(html).toContain('Spot-check')
    expect((html.match(/<h1/g) ?? []).length).toBe(1)
    for (const section of ['Coverage', 'Annotation quality', 'Flag kinds', 'Rejected candidates by model', 'Who annotated', 'Random documents'])
      expect(html, section).toContain(section)
  })

  it('carries none of the dropped signals', () => {
    for (const gone of ['Repair', 'repair', 'Low-confidence', 'stale', 'rubric version', 'judge model', 'org attribution'])
      expect(html, gone).not.toContain(gone)
  })

  it('shows the release’s quality table verbatim and highlights the model-roles row', () => {
    for (const q of verify.quality) {
      expect(html).toContain(q.f1)
      expect(html).toContain(q.n)
    }
    expect((html.match(/data-quality-models/g) ?? []).length).toBe(1)
  })

  it('explains every flag kind and counts flags and documents', () => {
    for (const k of ['subsumed', 'bib_only', 'matcher_fp', 'not_found', 'other'] as const) {
      expect(html).toContain(`data-flag-kind="${k}"`)
      expect(html).toContain(`<td class="num">${verify.flag_kinds[k]}</td>`)
    }
    expect(html).toContain('The grader could not locate the matched text')
  })

  it('links every rejected-candidate node to its model page', () => {
    for (const r of verify.rejected_nodes) {
      expect(html).toContain(`data-rejected-node="${r.node}"`)
      expect(html).toContain(`#/model/${r.node}`)
    }
  })

  it("states the all-zero rows with no flag or several in the release's terms", () => {
    const t = verify.totals
    expect(html).toContain('rejected candidates with no flag or several')
    expect(html).toContain(`in ${t.docs_with_irregular_zero_rows.toLocaleString()} documents:`)
    expect(html).toContain(`${t.zero_rows_unflagged.toLocaleString()} with no flag`)
    expect(html).toContain(`${t.zero_rows_multi_flagged.toLocaleString()} with several`)
    expect(t.zero_rows_unflagged).toBeGreaterThan(0)
  })

  it('lists annotators and provenance, stand-ins included', () => {
    expect(html).toContain('claude-opus-5-5')
    expect(html).toContain('override')
  })

  it('draws from the documents once they are there, and says it is loading before', () => {
    expect(html).toContain('data-matching="20"')
    expect(html).toContain('data-drawn="10"')
    expect(pending).toContain('Loading the documents for the sampler')
    expect(pending).toContain('Flag kinds') // the tables do not wait
  })

  it('says loudly when the totals and the rows disagree', () => {
    const out = renderToStaticMarkup(createElement(VerifyView, { core, verify, docs: docs.slice(1), docsError: null }))
    expect(out).toContain('disagree')
    expect(html).not.toContain('disagree')
  })
})
