// The model page. Three things are worth testing here and the rest is markup —
//
//   1. date granularity, because it is the one place this page can quietly invent precision;
//   2. the subtree rollup, because a family page's numbers are the whole point of the page;
//   3. the timeline model, where the two meet.
//
// Everything numeric is keyed to the COMMITTED FIXTURE (export/fixture, 18 documents of release
// 2026-11-22, the full 1,877-entry catalogue), so the literals below are facts about files in the
// repo. The cross-check tests re-derive the same numbers by a fold that does not go through
// rollup.ts, so a bug in the shared fold cannot make both sides agree.
//
// React.createElement rather than JSX, matching tests/render.test.ts, so this stays a .ts file.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DerivativeNote, ModelPage, filterSubtreeDocs, formatParams } from '../src/ModelPage'
import { CoreSchema } from '../src/contracts'
import type { DocRow } from '../src/contracts'
import { ROLE_BY_CODE } from '../src/palette'
import {
  daysInMonth,
  daysInYear,
  decimalYear,
  granularityNote,
  parsePartialDate,
  pubPoint,
  spreadOf,
} from '../src/partialDate'
import { COUNTING_RULE, docsTouchingSubtree } from '../src/rollup'
import { branchCounts, buildTimelineModel, derivativeOnlyDocs, pickLabels, roleDistribution, subtreeRoles } from '../src/subtreeRollup'
import { buildVocabIndex, subtree } from '../src/vocab'
import { core, docs, row as fixtureRow, synthRow } from './fixture'

const vocab = buildVocabIndex(core)

const nodesOf = (root: string) => subtree(vocab, root)
const docsOf = (root: string) => docsTouchingSubtree(docs, vocab, root)
const ids = (rows: readonly DocRow[]) => rows.map((d) => d.id)

// --- dates ---------------------------------------------------------------------------------------

describe('PartialDate parsing', () => {
  it('keeps the three granularities apart and covers the interval each one names', () => {
    expect(parsePartialDate('2024')).toMatchObject({ gran: 'year', start: 2024, end: 2025 })
    const month = parsePartialDate('2024-03')
    expect(month).toMatchObject({ gran: 'month', year: 2024, month: 3, day: null })
    expect(month?.start).toBeCloseTo(decimalYear(2024, 3, 1), 12)
    expect(month?.end).toBeCloseTo(decimalYear(2024, 4, 1), 12)
    const day = parsePartialDate('2024-03-11')
    expect(day).toMatchObject({ gran: 'day', year: 2024, month: 3, day: 11 })
    expect(day?.start).toBeCloseTo(decimalYear(2024, 3, 11), 12)
    // 2024 is a leap year, so one day is 1/366 of it — not 1/365, and not 1/12 of a month.
    expect((day?.end ?? 0) - (day?.start ?? 0)).toBeCloseTo(1 / 366, 12)
  })

  it('a December date ends at the next year rather than at month 13', () => {
    expect(parsePartialDate('2023-12')?.end).toBe(2024)
    expect(parsePartialDate('2023-12-31')?.end).toBeCloseTo(2024, 12)
  })

  it('rejects impossible dates instead of normalising them', () => {
    for (const bad of [
      '2024-00',
      '2024-13',
      '2024-03-00',
      '2024-03-32',
      '2023-02-29', // 2023 is not a leap year
      '2024-02-30',
      '2024/03/11',
      '2024-3-1',
      '20240311',
      'March 2024',
      '2024-03-11T09:00:00Z',
      '',
      null,
      undefined,
    ]) {
      expect(parsePartialDate(bad), `${bad} must not parse`).toBeNull()
    }
    expect(parsePartialDate('2024-02-29')).toMatchObject({ gran: 'day', day: 29 })
  })

  it('leap years are honoured in both the calendar and the axis', () => {
    expect(daysInYear(2024)).toBe(366)
    expect(daysInYear(2023)).toBe(365)
    expect(daysInYear(1900)).toBe(365) // century rule
    expect(daysInYear(2000)).toBe(366)
    expect(daysInMonth(2024, 2)).toBe(29)
    expect(daysInMonth(2023, 2)).toBe(28)
    expect(decimalYear(2024, 1, 1)).toBe(2024)
    expect(decimalYear(2024, 12, 31)).toBeCloseTo(2024 + 365 / 366, 12)
    expect(decimalYear(2023, 12, 31) + 1 / 365).toBeCloseTo(2024, 12)
  })

  it('string order and axis order agree across granularities', () => {
    const strings = ['2019', '2019-05', '2019-05-02', '2019-12-31', '2020', '2020-01-01', '2021-06']
    const starts = strings.map((s) => parsePartialDate(s)?.start ?? Number.NaN)
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThanOrEqual(starts[i - 1])
  })

  it('names the granularity only when it is coarser than a day', () => {
    expect(granularityNote(parsePartialDate('2024')!)).toBe('year granularity')
    expect(granularityNote(parsePartialDate('2024-03')!)).toBe('month granularity')
    expect(granularityNote(parsePartialDate('2024-03-11')!)).toBe('')
  })
})

describe('publication date placement', () => {
  it('places a year-only date (stored as the bare year) across its year', () => {
    const year = pubPoint('2026')
    expect(year).toMatchObject({ yearOnly: true })
    expect(year?.interval).toEqual([2026, 2027])
    const day = pubPoint('2024-01-02')!
    expect(day.yearOnly).toBe(false)
    expect(day.interval[1] - day.interval[0]).toBeCloseTo(1 / 366, 12)
  })

  it('treats a real 1 January publication day as a day: the release says which dates are year-only', () => {
    const jan1 = pubPoint('2024-01-01')!
    expect(jan1.yearOnly).toBe(false)
    expect(jan1.interval[0]).toBe(2024)
    expect(jan1.interval[1]).toBeCloseTo(2024 + 1 / 366, 12)
  })

  it('has nothing to place for a missing or unparseable date', () => {
    expect(pubPoint(null)).toBeNull()
    expect(pubPoint('')).toBeNull()
    expect(pubPoint('n/a')).toBeNull()
  })

  it('spreads a year-granularity dot deterministically inside [0, 1)', () => {
    for (const id of ['s16pact3wv21s', 'x', '', 'a-longer-document-id']) {
      const s = spreadOf(id)
      expect(s).toBeGreaterThanOrEqual(0)
      expect(s).toBeLessThan(1)
      expect(spreadOf(id)).toBe(s)
    }
    expect(spreadOf('a')).not.toBe(spreadOf('b'))
  })
})

// --- subtree rollup ------------------------------------------------------------------------------

/** The same "what does this doc say about these nodes" fold, written independently of rollup.ts:
 *  straight off the raw `r` map (catalogue rows only; `v` is never counted). Used to cross-check the
 *  shared fold rather than to replace it. */
function independentFold(doc: DocRow, nodes: ReadonlySet<string>): Record<string, number> {
  const merged: Record<string, number> = {}
  for (const packed of [doc.r]) {
    for (const [node, codes] of Object.entries(packed)) {
      if (!nodes.has(node)) continue
      for (const [code, strength] of Object.entries(codes)) {
        const role = ROLE_BY_CODE[code]
        if (role && strength > (merged[role] ?? 0)) merged[role] = strength
      }
    }
  }
  return merged
}

function independentTouch(doc: DocRow, nodes: ReadonlySet<string>): boolean {
  return Object.keys(doc.r).some((n) => nodes.has(n))
}

describe('subtree rollup (fixture)', () => {
  it('rolls a family up over its whole subtree', () => {
    expect(nodesOf('llama').size).toBe(49)
    // s001jbmrg8nn6 counts through its own llama-3.2-11b-vision row; its llama-2 variant row does not
    // count (see the llama-2 group below).
    expect(ids(docsOf('llama'))).toEqual([
      's001jbmrg8nn6',
      's0156s3wvbxtc',
      's01a0b3qjftvp',
      's0cnakb7fmngb',
      's16pact3wv21s',
      's1a65pqs1mw6d',
      's7b1621sgc6zn',
      'scn091mpb1e5w',
      'sg1cb4mm8k46d',
    ])
    // A leaf model is the same page with a one-node subtree.
    expect(nodesOf('gpt-4').size).toBe(1)
    // A group sits in between.
    expect(nodesOf('llama-2').size).toBe(4)
    expect(docsOf('llama-2')).toHaveLength(3)
  })

  it('agrees with a fold written independently of rollup.ts', () => {
    for (const root of ['llama', 'llama-2', 'gpt-4', 'claude', 'gemini', 'qwen3']) {
      const nodes = nodesOf(root)
      expect(ids(docsOf(root))).toEqual(ids(docs.filter((d) => independentTouch(d, nodes))))
      for (const doc of docs) expect(subtreeRoles(doc, nodes), `${root} / ${doc.id}`).toEqual(independentFold(doc, nodes))
    }
  })

  it('reads the model’s own row only: a stronger variant row does not raise it', () => {
    // scn091mpb1e5w: llama-3-8b {mn:2, ev:2} in its own row, {mn:3, ev:3} as a variant.
    expect(subtreeRoles(fixtureRow('scn091mpb1e5w'), new Set(['llama-3-8b']))).toEqual({
      mentioned: 2,
      evaluated_behavioral: 2,
    })
    // s16pact3wv21s: llama-3.1-8b {mn:4, it:2, md:3, ev:4, ai:4} against a variant {mn:3, md:3, ev:3}.
    expect(subtreeRoles(fixtureRow('s16pact3wv21s'), new Set(['llama-3.1-8b']))).toEqual({
      mentioned: 4,
      instrument: 2,
      modified: 3,
      evaluated_behavioral: 4,
      analyzed_internals: 4,
    })
  })

  it('counts the further documents that name only a derivative of the subtree', () => {
    // llama-2: s001jbmrg8nn6 has a llama-2 variant row and no row on the llama-2 subtree.
    expect(derivativeOnlyDocs(docs, nodesOf('llama-2'))).toBe(1)
    // llama-3.1-8b: s16pact3wv21s and scn091mpb1e5w have variant rows AND rows of their own.
    expect(derivativeOnlyDocs(docs, nodesOf('llama-3.1-8b'))).toBe(0)
    // llama: s001jbmrg8nn6 counts through its own llama-3.2-11b-vision row, so it is not "further".
    expect(derivativeOnlyDocs(docs, nodesOf('llama'))).toBe(0)
    const only = synthRow({ r: { 'gpt-4': { mn: 1 } }, v: { 'llama-2': { mn: 2 } } })
    expect(derivativeOnlyDocs([only], nodesOf('llama-2'))).toBe(1)
    expect(derivativeOnlyDocs([only], nodesOf('gpt-4'))).toBe(0)
    expect(derivativeOnlyDocs([synthRow({ r: { 'llama-2-7b': { mn: 1 } }, v: { 'llama-2': { mn: 2 } } })], nodesOf('llama-2'))).toBe(0)
  })

  it('counts the role distribution per doc, bucketed by that doc’s strongest strength', () => {
    const nodes = nodesOf('llama')
    const dist = roleDistribution(docsOf('llama'), nodes)
    expect(dist.docs).toBe(9)
    expect(dist.rows).toHaveLength(10)
    for (const r of dist.rows) {
      expect(r.byStrength.reduce((a, b) => a + b, 0), r.role).toBe(r.docs)
      expect(r.docs, r.role).toBe(
        docsTouchingSubtree(docs, vocab, 'llama', { role: r.role }).length,
      )
    }
    // every counted document mentions the subtree, so the mentioned bar is the whole page
    expect(dist.rows.find((r) => r.role === 'mentioned')?.docs).toBe(9)
    expect(dist.rows.find((r) => r.role === 'analyzed_internals')?.byStrength).toEqual([0, 0, 0, 1]) // s16pact3wv21s, ai 4
  })

  it('splits the evidence across direct children, counting a doc in each branch it touches', () => {
    const branches = branchCounts(docsOf('claude'), vocab, 'claude')
    const byChild = new Map(branches.map((b) => [b.child, b.docs]))
    expect(byChild.get('claude-opus')).toBe(4)
    expect(byChild.get('claude-sonnet')).toBe(6)
    expect(byChild.get('claude-haiku')).toBe(1)
    expect(byChild.get('claude-fable-5')).toBe(1)
    expect(byChild.get('claude-instant')).toBe(0)
    // Each branch count is the count that child's own page shows.
    for (const b of branches) expect(b.docs, b.child).toBe(docsOf(b.child).length)
    // Documents that compare members of different branches count in each.
    expect(branches.reduce((a, b) => a + b.docs, 0)).toBeGreaterThan(docsOf('claude').length)
    expect(branchCounts(docsOf('gpt-4'), vocab, 'gpt-4')).toEqual([])
  })

  it('orders children chronologically by the earliest date anywhere in each branch', () => {
    const branches = branchCounts(docsOf('claude'), vocab, 'claude')
    expect(branches.map((b) => b.child)).toEqual([
      'claude-numbered-line', // claude-1 released 2023-03-14; ties with Instant, broken on the label
      'claude-instant',
      'claude-opus', // claude-3-opus released 2024-03-04
      'claude-sonnet', // claude-3-sonnet the same day — the label breaks the tie
      'claude-haiku', // claude-3-haiku released 2024-03-13
      'claude-mythos', // only announced, 2026-04-07
      'claude-fable-5', // released 2026-06-09
      'claude-fable-5.1', // released 2026-09-01
    ])
    expect(branches[0].date).toMatchObject({ text: '2023-03-14', source: 'released', from: 'claude-1' })
    expect(branches[4].date).toMatchObject({ text: '2024-03-13', source: 'released', from: 'claude-3-haiku' })
    expect(branches[5].date).toMatchObject({ text: '2026-04-07', source: 'announced', from: 'claude-mythos-preview' })
    expect(branches[0].level).toBe('line')
    expect(branches[1].level).toBeNull()
    expect(branches[1].kind).toBe('model')
  })

  it('falls back to the earliest doc date, and puts a wholly undatable branch last', () => {
    const undated = structuredClone(core)
    for (const id of Object.keys(undated.vocab)) {
      if (id.startsWith('claude-opus') || id.startsWith('claude-3-opus')) {
        undated.vocab[id].released = null
        undated.vocab[id].announced = null
      }
    }
    const idx = buildVocabIndex(CoreSchema.parse(undated))
    const opus = branchCounts(docsOf('claude'), idx, 'claude').find((b) => b.child === 'claude-opus')!
    expect(opus.date?.source).toBe('doc')
    const opusDates = docsOf('claude-opus')
      .map((d) => d.d)
      .filter((d): d is string => !!d)
      .sort()
    expect(opus.date?.text).toBe(opusDates[0])

    const empty = structuredClone(core)
    for (const id of Object.keys(empty.vocab)) {
      empty.vocab[id].released = null
      empty.vocab[id].announced = null
    }
    const noDates = branchCounts([], buildVocabIndex(CoreSchema.parse(empty)), 'claude')
    expect(noDates.every((b) => b.date === null)).toBe(true)
    expect(noDates.map((b) => b.label)).toEqual([...noDates.map((b) => b.label)].sort((a, b) => a.localeCompare(b)))
  })
})

// --- timeline ------------------------------------------------------------------------------------

describe('timeline model (fixture)', () => {
  const model = buildTimelineModel(docsOf('llama'), nodesOf('llama'), vocab)!

  it('plots one dot per dated doc and reports the rest', () => {
    expect(model.dots).toHaveLength(9)
    expect(model.undated).toBe(0)
    expect(model.yearOnly).toBe(1) // s16pact3wv21s, a year-inferred date
    expect(model.unparsedMarkers).toBe(0)
    const claude = buildTimelineModel(docsOf('claude'), nodesOf('claude'), vocab)!
    expect(claude.undated).toBe(1) // s01p2pa38v5dp has no publication date
  })

  it('puts a day-granularity dot exactly on its day and spreads a year-only one across its year', () => {
    const day = model.dots.find((d) => d.id === 's0cnakb7fmngb')!
    expect(day.text).toBe('2025-05-01')
    expect(day.yearOnly).toBe(false)
    expect(day.x).toBeCloseTo(decimalYear(2025, 5, 1), 12)
    const year = model.dots.find((d) => d.id === 's16pact3wv21s')!
    expect(year.yearOnly).toBe(true)
    expect(year.text).toBe('2026')
    expect(year.x).toBeGreaterThan(2026)
    expect(year.x).toBeLessThan(2027)
    expect(buildTimelineModel(docsOf('llama'), nodesOf('llama'), vocab)!.dots.find((d) => d.id === 's16pact3wv21s')!.x).toBe(year.x)
  })

  it('colours a dot by the highest-precedence role over the whole subtree', () => {
    // s0cnakb7fmngb modifies (3), evaluates (3, on llama-3.2-1b), uses as instrument (2) and
    // mentions (4) llama models; evaluated_behavioral outranks the others in precedence, whatever
    // their strengths, and the dot carries its strength.
    const dot = model.dots.find((d) => d.id === 's0cnakb7fmngb')!
    expect(dot.role).toBe('evaluated_behavioral')
    expect(dot.strength).toBe(3)
  })

  it('carries the subtree lifecycle dates, earliest first, and snaps the axis to whole years', () => {
    expect(model.markers.length).toBeGreaterThan(10)
    for (let i = 1; i < model.markers.length; i++)
      expect(model.markers[i].date.start).toBeGreaterThanOrEqual(model.markers[i - 1].date.start)
    const [from, to] = model.domain
    expect(Number.isInteger(from) && Number.isInteger(to)).toBe(true)
    for (const dot of model.dots) {
      expect(dot.x).toBeGreaterThanOrEqual(from)
      expect(dot.x).toBeLessThanOrEqual(to)
    }
    for (const m of model.markers) {
      expect(m.date.start).toBeGreaterThanOrEqual(from)
      expect(m.date.end).toBeLessThanOrEqual(to)
    }
    expect(model.years[0]).toBe(from)
    expect(model.years[model.years.length - 1]).toBe(to)
  })

  it('keeps a coarse lifecycle date coarse', () => {
    // alexnet-1 is `released: "2012"` — a whole year wide.
    const alexnet = buildTimelineModel([], nodesOf('alexnet-1'), vocab)!
    expect(alexnet.markers).toHaveLength(1)
    expect(alexnet.markers[0].date).toMatchObject({ gran: 'year', start: 2012, end: 2013 })
    // claude-3.5-haiku is `released: "2024-11"` (a month, in a leap year) and announced 2024-10-22.
    const haiku = buildTimelineModel([], nodesOf('claude-3.5-haiku'), vocab)!.markers
    expect(haiku.map((m) => m.kind)).toEqual(['announced', 'released'])
    const released = haiku.find((m) => m.kind === 'released')!
    expect(released.date.gran).toBe('month')
    expect(released.date.end - released.date.start).toBeCloseTo(30 / 366, 12)
  })

  it('spreads year-only documents apart and omits the undated ones', () => {
    const synthetic = [
      synthRow({ id: 'a', d: '2024', r: { 'gpt-4': { mn: 2 } } }),
      synthRow({ id: 'b', d: '2024', r: { 'gpt-4': { mn: 2 } } }),
      synthRow({ id: 'c', d: '2024-01-02', r: { 'gpt-4': { mn: 2 } } }),
      synthRow({ id: 'd', d: null, r: { 'gpt-4': { mn: 2 } } }),
      synthRow({ id: 'e', d: 'sometime in 2024', r: { 'gpt-4': { mn: 2 } } }),
    ]
    const m = buildTimelineModel(synthetic, new Set(['gpt-4']), vocab)!
    expect(m.undated).toBe(2)
    expect(m.yearOnly).toBe(2)
    expect(ids(m.dots as unknown as DocRow[])).toEqual(['a', 'b', 'c'])
    const [a, b, c] = m.dots
    for (const dot of [a, b]) {
      expect(dot.text).toBe('2024')
      expect(dot.x).toBeGreaterThanOrEqual(2024)
      expect(dot.x).toBeLessThan(2025)
      expect(dot.x).not.toBe(2024)
    }
    expect(a.x).not.toBe(b.x)
    expect(c.yearOnly).toBe(false)
    expect(c.x).toBeCloseTo(decimalYear(2024, 1, 2), 12)
  })

  it('is null when there is nothing datable at all', () => {
    expect(buildTimelineModel([], new Set(['no-such-node']), vocab)).toBeNull()
    expect(buildTimelineModel([synthRow({ d: null })], new Set(['no-such-node']), vocab)).toBeNull()
    expect(buildTimelineModel([], new Set(['gpt-4']), vocab)?.domain).toEqual([2023, 2024])
  })

  it('drops overlapping marker labels left to right, keeping the tick', () => {
    expect(pickLabels([0, 10, 100, 105, 200], 50)).toEqual([true, false, true, false, true])
    expect(pickLabels([], 50)).toEqual([])
    expect(pickLabels([5], 50)).toEqual([true])
    expect(pickLabels([0, 50, 100], 50)).toEqual([true, true, true])
  })
})

// --- page ----------------------------------------------------------------------------------------

describe('model page rendering (fixture)', () => {
  const html = (id: string) => renderToStaticMarkup(createElement(ModelPage, { core, docs, id }))

  it('renders a family, a group and a leaf model from the same component', () => {
    for (const [id, kind] of [
      ['llama', 'family'],
      ['llama-2', 'group'],
      ['gpt-4', 'model'],
    ] as const) {
      const out = html(id)
      expect(out).toContain(kind)
      expect(out).toContain('Timeline')
      expect(out).toContain('Documents')
      expect(out).toContain(`data-node="${id}"`)
      expect(out).toContain(`data-total="${docsOf(id).length}"`)
      expect((out.match(/<h1/g) ?? []).length).toBe(1)
    }
  })

  it('hooks every role bar with its role and document count', () => {
    const out = html('llama')
    const dist = roleDistribution(docsOf('llama'), nodesOf('llama'))
    for (const r of dist.rows) expect(out).toContain(`data-role="${r.role}" data-count="${r.docs}"`)
  })

  it('states the counting rule, and no flagged count', () => {
    const out = html('llama')
    expect(out).toContain(COUNTING_RULE.slice(0, 60))
    // the old per-page "n flagged" count is gone
    expect(out).not.toMatch(/\d+ flagged/)
  })

  it('says how many further documents name only a derivative, and only when there are any', () => {
    const out = html('llama-2')
    expect(out).toContain('data-derivative-only="1"')
    expect(out).toContain(
      '1 further document names a derivative (a fine-tune or a size variant) of this model or of one below it without naming any of these models directly; it is not counted here.',
    )
    expect(html('llama-3.1-8b')).not.toContain('data-derivative-only')
    const leaf = renderToStaticMarkup(createElement(DerivativeNote, { n: 52, below: false }))
    expect(leaf).toContain(
      '52 further documents name a derivative (a fine-tune or a size variant) without naming the model itself; they are not counted here.',
    )
    // The variant-only document is not on the page's list or in its total.
    expect(out).toContain(`data-total="${docsOf('llama-2').length}"`)
    expect(out).toContain('data-doc-row="s0cnakb7fmngb"')
    expect(out).not.toContain('data-doc-row="s001jbmrg8nn6"')
  })

  it('shows the header facts a node page exists to show', () => {
    const out = html('gpt-4')
    expect(out).toContain('2023-03-14') // released
    expect(out).toContain('#/org/openai') // maker, linked to its organisation page
    expect(out).toContain('OpenAI')
    expect(out).toContain('#/model/gpt') // ancestry breadcrumb
    const group = html('llama-2')
    expect(group).toContain('#/model/llama-2-7b') // child link
    expect(group).toContain('#/model/llama') // parent breadcrumb
  })

  it('states the granularity of a coarse lifecycle date next to it', () => {
    expect(html('alexnet-1')).toContain('(year granularity)')
    expect(html('claude-3.5-haiku')).toContain('(month granularity)')
    const day = html('gpt-4')
    expect(day).not.toContain('(year granularity)')
    expect(day).not.toContain('(month granularity)')
  })

  it('renders role bars with palette colours, not CSS defaults', () => {
    expect(html('llama')).toMatch(/rgba\(\d+, ?\d+, ?\d+, ?[\d.]+\)/)
  })

  it('renders an unknown id as the not-found view', () => {
    const out = html('no-such-model')
    expect(out).toContain('data-notfound')
    expect(out).toContain('no-such-model')
  })

  it('filters the doc list by role and strength the way the page does', () => {
    const nodes = nodesOf('gpt')
    const all = docsOf('gpt')
    expect(filterSubtreeDocs(all, nodes, '', 0)).toHaveLength(all.length)
    expect(ids(filterSubtreeDocs(all, nodes, 'introduced', 0))).toEqual(['s05syb9m5ra6v'])
    expect(ids(filterSubtreeDocs(all, nodes, 'modified', 0))).toEqual(['s01a0b3qjftvp', 's05syb9m5ra6v'])
    expect(filterSubtreeDocs(all, nodes, 'usage_experience', 0)).toHaveLength(1)
    expect(filterSubtreeDocs(all, nodes, 'built_on', 0)).toHaveLength(0)
    const ev = filterSubtreeDocs(all, nodes, 'evaluated_behavioral', 0).length
    const ev4 = filterSubtreeDocs(all, nodes, 'evaluated_behavioral', 4).length
    expect(ev4).toBeGreaterThan(0)
    expect(ev4).toBeLessThan(ev)
  })

  it('formats parameter counts in the units model cards use', () => {
    expect(formatParams(117)).toBe('117M')
    expect(formatParams(7)).toBe('7.0M')
    expect(formatParams(7000)).toBe('7.0B')
    expect(formatParams(405000)).toBe('405B')
  })
})
