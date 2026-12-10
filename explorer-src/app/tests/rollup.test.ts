// rollup.ts is what the matrix and the entity pages join on, so these tests run it against the REAL
// committed fixture rather than hand-built rows — the interesting behaviour (variant folding, subtree
// closure, organisation membership) only shows up on data the export actually produced.
//
// Fixture facts used below (export/fixture/, release 2026-11-22; doc ids in doc_id order):
//   s0156s3wvbxtc  flan-palm      r={mn:2, cw:2}          v={mn:1, cw:1}   (variant strictly weaker)
//   s16pact3wv21s  llama-3.1-8b   r={mn:4,it:2,md:3,ev:4,ai:4}  v={mn:3,md:3,ev:3}
//   scn091mpb1e5w  llama-3-8b     r={mn:2, ev:2}          v={mn:3, ev:3}   (variant raises it)
//   s001jbmrg8nn6  llama-2        no row of its own       v={mn:2, ev:2}   (variant only)
//   the llama-2 subtree (llama-2, -7b, -13b, -70b): s0156s3wvbxtc grades 7b and 13b at {mn:1,cw:1},
//   s0cnakb7fmngb grades 7b {mn:3,md:3,ev:2} and 13b {mn:2,it:2,md:2,ev:1}, s16pact3wv21s grades
//   llama-2 itself {mn:1}
//   gpt-4o is graded on four semantic_scholar documents, one openalex, one far_ai_blog, one openai_cards

import { describe, expect, it } from 'vitest'
import type { DocRow } from '../src/contracts'
import { expandCodes } from '../src/palette'
import {
  aggregateCells,
  countReducer,
  docNodeRoles,
  docOrgs,
  docOrgsWithBasis,
  docsTouchingSubtree,
  maxDocCount,
  roleMaxReducer,
} from '../src/rollup'
import { buildVocabIndex, subtree } from '../src/vocab'
import { core, docs, row, synthRow } from './fixture'

const vocab = buildVocabIndex(core)
const ids = (rows: readonly DocRow[]) => rows.map((d) => d.id)

describe('docNodeRoles', () => {
  it('expands the role codes to role names', () => {
    expect(docNodeRoles(row('s0cnakb7fmngb')).get('llama-2-7b')).toEqual({
      mentioned: 3,
      modified: 3,
      evaluated_behavioral: 2,
    })
  })

  it('leaves variants out by default', () => {
    // On this document the model's own row says {mn:2, ev:2} and the variant row says 3 for both. A
    // consumer that did not ask for variants must not see the 3.
    expect(docNodeRoles(row('scn091mpb1e5w')).get('llama-3-8b')).toEqual({ mentioned: 2, evaluated_behavioral: 2 })
  })

  it('folds variants in with includeVariants, taking the max per role', () => {
    expect(docNodeRoles(row('scn091mpb1e5w'), { includeVariants: true }).get('llama-3-8b')).toEqual({
      mentioned: 3,
      evaluated_behavioral: 3,
    })
  })

  it('max means max — a weaker variant row never lowers the model’s own row', () => {
    // Needs a (doc, node) whose `v` row is STRICTLY weaker than its `r` row on some role: only then
    // does "max" differ from "overwrite". Found in the fixture rather than built.
    const weaker = docs.flatMap((d) =>
      Object.entries(d.v ?? {}).flatMap(([node, codes]) => {
        const own = d.r[node]
        if (!own) return []
        const r = expandCodes(own) as Record<string, number>
        const v = expandCodes(codes) as Record<string, number>
        return Object.entries(v).some(([role, s]) => s < (r[role] ?? 0)) ? [[d.id, node] as [string, string]] : []
      }),
    )
    expect(weaker).toContainEqual(['s0156s3wvbxtc', 'flan-palm'])
    expect(weaker).toContainEqual(['s16pact3wv21s', 'llama-3.1-8b'])
    for (const [id, node] of weaker) {
      const d = row(id)
      expect(docNodeRoles(d, { includeVariants: true }).get(node)).toEqual(docNodeRoles(d).get(node))
    }
    expect(docNodeRoles(row('s0156s3wvbxtc'), { includeVariants: true }).get('flan-palm')).toEqual({
      mentioned: 2,
      cited_work: 2,
    })
  })

  it('adds a node that exists ONLY as a variant row', () => {
    const d = row('s001jbmrg8nn6')
    expect(d.r['llama-2']).toBeUndefined()
    expect(docNodeRoles(d).has('llama-2')).toBe(false)
    expect(docNodeRoles(d, { includeVariants: true }).get('llama-2')).toEqual({
      mentioned: 2,
      evaluated_behavioral: 2,
    })
  })

  it('reports only models with a role: rejected candidates are not in the rows at all', () => {
    // s002jdfjm1k5j has only all-zero candidates; its row is empty and so is the fold.
    expect(row('s002jdfjm1k5j').r).toEqual({})
    expect(docNodeRoles(row('s002jdfjm1k5j'), { includeVariants: true }).size).toBe(0)
    for (const d of docs)
      for (const roles of docNodeRoles(d, { includeVariants: true }).values())
        expect(roles.mentioned, d.id).toBeGreaterThanOrEqual(1)
  })

  it('is memoised per row and per fold mode', () => {
    const d = row('scn091mpb1e5w')
    expect(docNodeRoles(d)).toBe(docNodeRoles(d))
    expect(docNodeRoles(d, { includeVariants: true })).toBe(docNodeRoles(d, { includeVariants: true }))
    expect(docNodeRoles(d)).not.toBe(docNodeRoles(d, { includeVariants: true }))
  })
})

describe('docsTouchingSubtree', () => {
  it('closes over the subtree, not just the named node', () => {
    expect(subtree(vocab, 'llama-2')).toEqual(new Set(['llama-2', 'llama-2-7b', 'llama-2-13b', 'llama-2-70b']))
    // s0156s3wvbxtc and s0cnakb7fmngb never grade `llama-2` itself, only its sizes.
    expect(row('s0cnakb7fmngb').r['llama-2']).toBeUndefined()
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2'))).toEqual([
      's0156s3wvbxtc',
      's0cnakb7fmngb',
      's16pact3wv21s',
    ])
  })

  it('minStrength filters on the roles', () => {
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', { minStrength: 3 }))).toEqual(['s0cnakb7fmngb'])
    expect(docsTouchingSubtree(docs, vocab, 'llama-2', { minStrength: 1 })).toHaveLength(3)
  })

  it('role filters on that role specifically', () => {
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', { role: 'modified' }))).toEqual(['s0cnakb7fmngb'])
    expect(docsTouchingSubtree(docs, vocab, 'llama-2', { role: 'introduced' })).toHaveLength(0)
  })

  it('requires the predicates to hold on the SAME node', () => {
    // s0cnakb7fmngb has instrument 2 on llama-2-13b and strength 3 (mentioned, modified) on
    // llama-2-7b. "instrument >= 3" must not be assembled from the two.
    expect(docsTouchingSubtree(docs, vocab, 'llama-2', { role: 'instrument', minStrength: 3 })).toHaveLength(0)
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', { role: 'instrument' }))).toEqual(['s0cnakb7fmngb'])
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', { minStrength: 3 }))).toEqual(['s0cnakb7fmngb'])
  })

  it('counts variant-only evidence when asked to', () => {
    const opts = { role: 'evaluated_behavioral', minStrength: 2 } as const
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', opts))).toEqual(['s0cnakb7fmngb'])
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', { ...opts, includeVariants: true }))).toEqual([
      's001jbmrg8nn6',
      's0cnakb7fmngb',
    ])
  })

  it('an unknown root matches nothing rather than everything', () => {
    expect(docsTouchingSubtree(docs, vocab, 'no-such-node')).toHaveLength(0)
  })
})

describe('aggregateCells', () => {
  const channelKey = (d: DocRow) => [d.ch ?? '(none)']
  const nodeKey = (d: DocRow) => [...docNodeRoles(d).keys()]

  it('counts docs per (row, column) and keeps the cell membership', () => {
    const agg = aggregateCells(docs, nodeKey, channelKey, countReducer)
    expect(agg.get('gpt-4o', 'semantic_scholar')?.docIds).toEqual([
      's0156s3wvbxtc',
      's7b1621sgc6zn',
      'scn091mpb1e5w',
      'sg1cb4mm8k46d',
    ])
    expect(agg.get('gpt-4o', 'openalex')?.docIds).toEqual(['s16pact3wv21s'])
    // `grok-4.1` is graded on one openalex document only, so its semantic_scholar cell does not exist.
    expect(agg.get('grok-4.1', 'semantic_scholar')).toBeUndefined()
  })

  it('a doc contributes to the cross product of its row and column keys', () => {
    const one = docs.filter((d) => d.id === 's0c08vy0xx2mp')
    const agg = aggregateCells(one, nodeKey, channelKey, countReducer)
    expect([...agg.rowKeys].sort()).toEqual([
      'gemini',
      'gemini-3',
      'gemini-3-pro',
      'gemini-3.1-pro',
      'gemini-3.5-transcribe',
      'gemini-3.7-flash',
    ])
    for (const node of agg.rowKeys) expect(agg.get(node, 'deepmind_cards')?.docs).toBe(1)
  })

  it('column keys can come from the roles themselves', () => {
    const roleKey = (d: DocRow) => {
      const set = new Set<string>()
      for (const roles of docNodeRoles(d).values()) for (const r of Object.keys(roles)) set.add(r)
      return [...set]
    }
    const agg = aggregateCells(docs, nodeKey, roleKey, countReducer)
    expect(agg.get('gemini-3.5-transcribe', 'introduced')?.docIds).toEqual(['s0c08vy0xx2mp'])
    expect(agg.colKeys).toContain('evaluated_behavioral')
  })

  it('drops a doc with no key on either axis', () => {
    const agg = aggregateCells(docs, nodeKey, () => [], countReducer)
    expect(agg.rowKeys).toHaveLength(0)
    expect(agg.cells.size).toBe(0)
  })

  it('roleMaxReducer takes the max across the docs of a cell', () => {
    const agg = aggregateCells(docs, nodeKey, channelKey, roleMaxReducer())
    expect(agg.get('gpt-4o', 'semantic_scholar')).toEqual({
      mentioned: 4,
      cited_work: 1,
      instrument: 3,
      evaluated_behavioral: 4,
    })
    expect(agg.get('gpt-4o', 'openalex')).toEqual({ mentioned: 3, instrument: 3, evaluated_behavioral: 3 })
  })

  it('maxDocCount finds the busiest cell — the logIntensity denominator', () => {
    const agg = aggregateCells(docs, nodeKey, () => ['all'], countReducer)
    let observed = 0
    for (const r of agg.cells.values()) for (const c of r.values()) observed = Math.max(observed, c.docs)
    expect(maxDocCount(agg)).toBe(observed)
    expect(observed).toBeGreaterThan(1)
  })

  it('flagged counts ride along with the doc counts', () => {
    const cell = aggregateCells(docs, () => ['all'], () => ['all'], countReducer).get('all', 'all')
    expect(cell?.docs).toBe(docs.length)
    expect(cell?.flagged).toBe(docs.filter((d) => d.fl !== 0).length)
  })
})

describe('docOrgs — the organisation union every surface reads', () => {
  it('puts the channel organisations first, then the affiliations, deduplicated', () => {
    expect(docOrgs(synthRow({ oc: ['anthropic'], oa: ['epfl', 'anthropic', 'redwood'] }))).toEqual([
      'anthropic',
      'epfl',
      'redwood',
    ])
    expect(docOrgs(synthRow({ oa: ['mit', 'mit'] }))).toEqual(['mit'])
  })

  it('reports nothing for a document with no organisation', () => {
    expect(docOrgs(synthRow({}))).toEqual([])
    expect(docOrgs(row('s1ghy9300znvn'))).toEqual([])
  })

  it('reads both bases on the fixture', () => {
    expect(docOrgs(row('s01a0b3qjftvp'))).toEqual(['far-ai']) // far_ai_blog
    expect(docOrgs(row('s001jbmrg8nn6'))).toEqual(['shanghai-jiao-tong-university', 'microsoft'])
    for (const d of docs) {
      const orgs = docOrgs(d)
      expect(orgs.slice(0, d.oc.length), d.id).toEqual(d.oc)
      for (const o of d.oa) expect(orgs, d.id).toContain(o)
    }
  })

  it('keeps one entry per (organisation, basis) in docOrgsWithBasis, channel first', () => {
    expect(docOrgsWithBasis(synthRow({ oc: ['anthropic'], oa: ['anthropic', 'epfl'] }))).toEqual([
      { org: 'anthropic', basis: 'channel' },
      { org: 'anthropic', basis: 'affiliation' },
      { org: 'epfl', basis: 'affiliation' },
    ])
  })
})
