// The matrix aggregation, against the REAL committed fixture (18 documents of release 2026-11-22,
// the full 1,877-entry catalogue). Hand-built rows would not exercise the two things that actually
// go wrong here — the subtree rollup and the (row, column) pairing on the roles axis — because both
// only have teeth when a document carries different roles on different parts of the tree.
//
// Fixture facts used below (export/fixture/):
//   s0c08vy0xx2mp  the Gemini 3.5 model card (deepmind_cards → Google DeepMind, a unit of Google):
//                  introduces gemini-3.5-transcribe, gives gemini-3-pro only {mn:2, md:2}
//   s001jbmrg8nn6  llama-2 as a variant only, {mn:2, ev:2} (not counted); affiliations Shanghai Jiao Tong
//                  University and Microsoft
//   s0cnakb7fmngb  llama-2-7b {mn:3, md:3, ev:2}, llama-2-13b {mn:2, it:2, md:2, ev:1}
//   the gemini subtree: s007ezr9e45et (preprint), s0156s3wvbxtc (journal), s01a0b3qjftvp (forum
//   post), s0c08vy0xx2mp (model card), s7b1621sgc6zn and scn091mpb1e5w (paper)
//   scn091mpb1e5w  affiliations Anthropic, five universities and ML Alignment & Theory Scholars

import { describe, expect, it } from 'vitest'
import type { DocRow } from '../src/contracts'
import {
  DOC_TYPE_GROUPS,
  LENSES,
  ancestorClosure,
  buildAggregate,
  buildRows,
  cellDocs,
  cellMax,
  cellSummary,
  cellText,
  columns,
  columnsOf,
  compact,
  docTypeGroup,
  expandableRows,
  lensFor,
  nodeStats,
  rowSignals,
  unknownNodes,
} from '../src/matrix'
import type { MatrixRow } from '../src/matrix'
import { ROLES, ROLE_ABBR, paintDensity, paintRoleMix } from '../src/palette'
import { docOrgs, docsTouchingSubtree, orgColumnResolver } from '../src/rollup'
import { buildVocabIndex } from '../src/vocab'
import { core, docs, row, synthRow } from './fixture'

const vocab = buildVocabIndex(core)
const stats = nodeStats(docs, vocab)
const NO_EXPANSION: ReadonlySet<string> = new Set()
const rowIds = (rows: readonly MatrixRow[]): string[] => rows.map((r) => r.id)
const ids = (rows: readonly DocRow[]) => rows.map((d) => d.id)
const subtreeIds = (node: string) => ids(docsTouchingSubtree(docs, vocab, node))

describe('nodeStats (the row totals)', () => {
  it('agrees with rollup.docsTouchingSubtree on every node it reports', () => {
    // The independent path: rollup filters the corpus per node, this counts in one pass over the
    // ancestor closure. They must not be able to disagree about what a family row contains.
    for (const [id, n] of stats) expect(n, `node ${id}`).toBe(subtreeIds(id).length)
    expect(stats.size).toBeGreaterThan(100)
  })

  it('counts a family once per document, not once per model graded', () => {
    // s0c08vy0xx2mp grades six gemini nodes; it is one document of the gemini row.
    expect(subtreeIds('gemini')).toEqual([
      's007ezr9e45et',
      's0156s3wvbxtc',
      's01a0b3qjftvp',
      's0c08vy0xx2mp',
      's1a65pqs1mw6d',
      's7b1621sgc6zn',
      'scn091mpb1e5w',
    ])
    expect(stats.get('gemini')).toBe(7)
  })

  it('does not count variant-only evidence (catalogue rows only)', () => {
    // llama-2: s0156s3wvbxtc and s0cnakb7fmngb grade its sizes, s16pact3wv21s grades it;
    // s001jbmrg8nn6 names only a derivative of it (a variant row) and is not counted.
    expect(row('s001jbmrg8nn6').r['llama-2']).toBeUndefined()
    expect(row('s001jbmrg8nn6').v?.['llama-2']).toBeDefined()
    expect(stats.get('llama-2')).toBe(3)
    expect(subtreeIds('llama-2')).not.toContain('s001jbmrg8nn6')
    // The opt-in fold still sees it (the Documents filter and the sampler offer it).
    expect(ids(docsTouchingSubtree(docs, vocab, 'llama-2', { includeVariants: true }))).toContain('s001jbmrg8nn6')
  })

  it('never counts a document without a model at strength 1 or more', () => {
    for (const id of ['s002jdfjm1k5j', 's00964dp0w5g4', 's9710zjwcdf0j', 's1ghy9300znvn'])
      expect(rowSignals(vocab)(docs.find((d) => d.id === id) as DocRow).size, id).toBe(0)
  })

  it('finds no node id outside the exported catalogue, and reports one that is', () => {
    expect(unknownNodes(docs, vocab)).toEqual([])
    expect(unknownNodes([synthRow({ r: { 'no-such-model': { mn: 1 } } })], vocab)).toEqual(['no-such-model'])
  })

  it('precomputes the ancestor closure once per catalogue', () => {
    const closure = ancestorClosure(vocab)
    expect(closure('gemini-3.5-transcribe')).toEqual(['gemini-3.5-transcribe', 'gemini-3.5', 'gemini'])
    expect(closure('not-a-node')).toEqual(['not-a-node'])
    expect(ancestorClosure(vocab)('gemini-3.5')).toBe(closure('gemini-3.5'))
  })
})

describe('buildRows', () => {
  it('shows catalogue roots only until something is expanded', () => {
    const rows = buildRows(vocab, stats, NO_EXPANSION)
    for (const row of rows) {
      expect(row.depth).toBe(0)
      expect(vocab.byId.get(row.id)?.parent).toBeNull()
    }
    expect(rows.length).toBeGreaterThan(10)
  })

  it('orders rows by document count, descending, with the row total on each', () => {
    const rows = buildRows(vocab, stats, NO_EXPANSION)
    const counts = rows.map((r) => r.count)
    expect([...counts].sort((a, b) => b - a)).toEqual(counts)
    expect(rows[0].id).toBe('gpt')
    for (const r of rows) expect(r.count).toBe(stats.get(r.id))
  })

  it('inserts a node’s live children directly under it when expanded', () => {
    const rows = buildRows(vocab, stats, new Set(['llama']))
    const at = rowIds(rows).indexOf('llama')
    const kids = rows.slice(at + 1).filter((r) => r.depth > 0)
    expect(rowIds(kids)).toContain('llama-2')
    for (const kid of kids) expect(stats.get(kid.id)).toBeGreaterThan(0)
    expect(kids.length).toBeLessThan((vocab.children.get('llama') ?? []).length)
  })

  it('reports how many children an expansion would reveal', () => {
    const [llama] = buildRows(vocab, stats, NO_EXPANSION).filter((r) => r.id === 'llama')
    const kids = buildRows(vocab, stats, new Set(['llama'])).filter((r) => r.depth === 1)
    expect(llama.kids).toBe(kids.length)
  })

  it('expandableRows names exactly the rows with a twisty', () => {
    const expandable = expandableRows(vocab, stats)
    for (const row of buildRows(vocab, stats, expandable)) expect(expandable.has(row.id), row.id).toBe(row.kids > 0)
  })
})

describe('column axes', () => {
  it('has the ten roles in the rubric’s order, and no mentions-only column', () => {
    expect(columns('roles', core).map((c) => c.key)).toEqual([...ROLES])
    expect(columns('roles', core).map((c) => c.label)).toEqual(ROLES.map((r) => ROLE_ABBR[r]))
  })

  it('groups the providers’ document types', () => {
    expect(columns('doctypes', core).map((c) => c.key)).toEqual(['preprint', 'paper', 'forum_post', 'lab_blog', 'card', 'other'])
    expect(docTypeGroup('preprint')).toBe('preprint')
    for (const t of ['paper', 'conference', 'journal']) expect(docTypeGroup(t)).toBe('paper')
    expect(docTypeGroup('forum_post')).toBe('forum_post')
    expect(docTypeGroup('lab_blog')).toBe('lab_blog')
    for (const t of ['system_card', 'model_card']) expect(docTypeGroup(t)).toBe('card')
    for (const t of ['book', 'framework_policy', 'other', null]) expect(docTypeGroup(t)).toBe('other')
    expect(DOC_TYPE_GROUPS.find((g) => g.key === 'other')?.types).toEqual([])
  })

  it('takes the organisation columns from core.json, with their rule as the header title', () => {
    const cols = columns('orgs', core)
    expect(cols.map((c) => c.key)).toEqual(core.org_columns.map((c) => c.key))
    const google = cols.find((c) => c.key === 'google')
    expect(google?.title).toContain('Google DeepMind')
    expect(google?.title).toContain('Columns overlap')
    expect(cols.at(-1)?.key).toBe('_none')
  })

  it('has two lenses: documents and role mix', () => {
    expect(LENSES.map((l) => l.key)).toEqual(['docs', 'roles'])
  })
})

describe('buildAggregate — roles axis', () => {
  const agg = buildAggregate(docs, vocab, 'roles', core)
  const cell = (r: string, c: string) => ids(cellDocs(docs, vocab, 'roles', core, r, c))

  it('pairs a role with the row that actually carries it', () => {
    // s0c08vy0xx2mp introduces gemini-3.5-transcribe and gives gemini-3-pro only {mn, md}: it must
    // land in (gemini, introduced) but not in (gemini-3-pro, introduced).
    expect(cell('gemini', 'introduced')).toEqual(['s0c08vy0xx2mp'])
    expect(cell('gemini-3-pro', 'introduced')).toEqual([])
    expect(agg.get('gemini-3-pro', 'introduced')).toBeUndefined()
    expect(cell('gemini-3-pro', 'modified')).toEqual(['s0c08vy0xx2mp'])
  })

  it('puts every document of a row in the mentioned column, so it equals the row total', () => {
    // mentioned is at least every other role, so a document counted for a row is in its mentioned
    // column; the union over all columns is the row, and so is the mentioned column alone.
    for (const [id, n] of stats) {
      expect(agg.get(id, 'mentioned')?.docs, id).toBe(n)
      const seen = new Set<string>()
      for (const role of ROLES) for (const d of cell(id, role)) seen.add(d)
      expect([...seen].sort(), id).toEqual(subtreeIds(id).sort())
    }
  })

  it('agrees with the drawer: a cell’s count is the length of its document list', () => {
    for (const [rowKey, r] of agg.cells) for (const [colKey, c] of r) expect(cell(rowKey, colKey).length).toBe(c.docs)
  })

  it('leaves variant rows out of the lineage', () => {
    // s001jbmrg8nn6 reaches llama-2 only through a variant at ev 2: not in the cell.
    expect(cell('llama-2', 'evaluated_behavioral')).toEqual(['s0cnakb7fmngb'])
  })

  it('holds only the column’s own role in the cell, at its highest strength', () => {
    expect(agg.get('llama-2', 'modified')?.roles).toEqual({ modified: 3 })
    expect(agg.get('gemini', 'introduced')?.roles).toEqual({ introduced: 4 })
  })
})

describe('buildAggregate — document-level axes', () => {
  it('partitions each row across the document types', () => {
    const agg = buildAggregate(docs, vocab, 'doctypes', core)
    for (const [id, n] of stats) {
      const total = DOC_TYPE_GROUPS.reduce((s, g) => s + (agg.get(id, g.key)?.docs ?? 0), 0)
      expect(total, id).toBe(n)
    }
    const cell = (c: string) => ids(cellDocs(docs, vocab, 'doctypes', core, 'gemini', c))
    expect(cell('paper')).toEqual(['s0156s3wvbxtc', 's7b1621sgc6zn', 'scn091mpb1e5w']) // journal + paper
    expect(cell('card')).toEqual(['s0c08vy0xx2mp'])
    expect(cell('forum_post')).toEqual(['s01a0b3qjftvp'])
    expect(cell('preprint')).toEqual(['s007ezr9e45et', 's1a65pqs1mw6d'])
    expect(agg.get('gemini', 'lab_blog')).toBeUndefined()
  })

  it('merges the whole subtree’s roles into a document-level cell', () => {
    const agg = buildAggregate(docs, vocab, 'doctypes', core)
    // gemini × card is s0c08vy0xx2mp alone: the max over its six gemini nodes (catalogue rows only;
    // its gemini-3.5 variant row is not counted).
    expect(agg.get('gemini', 'card')?.roles).toEqual({
      mentioned: 4,
      modified: 2,
      evaluated_behavioral: 3,
      introduced: 4,
    })
  })

  it('places organisations by the parent chain: Google DeepMind counts under Google', () => {
    const cell = (r: string, c: string) => ids(cellDocs(docs, vocab, 'orgs', core, r, c))
    expect(cell('gemini', 'google')).toEqual(['s0c08vy0xx2mp'])
    expect(cell('gpt', 'far-ai')).toEqual(['s01a0b3qjftvp'])
    // a university and a company: two aggregate columns for one document
    expect(cell('llama', '_universities')).toContain('s001jbmrg8nn6')
    expect(cell('llama', '_companies')).toContain('s001jbmrg8nn6')
  })

  it('counts a multi-organisation document under every column one of its organisations falls in', () => {
    const resolve = orgColumnResolver(core)
    expect(resolve(docs.find((d) => d.id === 'scn091mpb1e5w') as DocRow)).toEqual(['anthropic', '_universities', '_other'])
    const agg = buildAggregate(docs, vocab, 'orgs', core)
    for (const key of ['anthropic', '_universities', '_other'])
      expect(cellDocs(docs, vocab, 'orgs', core, 'gpt', key).map((d) => d.id), key).toContain('scn091mpb1e5w')
    expect(agg.get('gpt', 'anthropic')?.docs).toBeGreaterThan(0)
  })

  it('covers every document of a row in some column, and the no-organisation column holds no organisation', () => {
    const agg = buildAggregate(docs, vocab, 'orgs', core)
    const keys = core.org_columns.map((c) => c.key)
    for (const [id] of stats) {
      const seen = new Set<string>()
      for (const k of keys) for (const d of cellDocs(docs, vocab, 'orgs', core, id, k)) seen.add(d.id)
      expect(seen.size, id).toBe(stats.get(id))
      for (const d of cellDocs(docs, vocab, 'orgs', core, id, '_none')) expect(docOrgs(d), d.id).toEqual([])
    }
    expect(agg.colKeys.every((k) => keys.includes(k))).toBe(true)
  })

  it('re-derives the export’s per-column document counts', () => {
    const colsOf = columnsOf('orgs', core)
    for (const col of core.org_columns) {
      const n = docs.filter((d) => colsOf(d, {}).includes(col.key)).length
      expect(n, col.key).toBe(col.docs)
    }
  })
})

describe('lenses', () => {
  const rows = buildRows(vocab, stats, NO_EXPANSION)
  const agg = buildAggregate(docs, vocab, 'doctypes', core)
  const max = cellMax(agg, rows)

  it('takes the shading maximum over the rows on screen', () => {
    let observed = 0
    for (const r of rows) for (const c of agg.cells.get(r.id)?.values() ?? []) observed = Math.max(observed, c.docs)
    expect(max).toBe(observed)
    expect(cellMax(agg)).toBeGreaterThanOrEqual(max)
  })

  it('paints density through the palette ramp, not a local one', () => {
    const cell = agg.get('gpt', 'paper')!
    expect(lensFor('docs', max)(cell)).toEqual(paintDensity(cell.docs, max))
    expect(cellText('docs', cell)).toBe(String(cell.docs))
  })

  it('paints the role mix from the cell’s roles and prints the top role', () => {
    const cell = agg.get('gemini', 'card')!
    expect(lensFor('roles', max)(cell)).toEqual(paintRoleMix(cell.roles))
    // Precedence, not strength: introduced outranks mentioned at the same 4.
    expect(cellText('roles', cell, 'doctypes')).toBe('intro')
  })

  it('prints the strength instead of the role on the roles axis', () => {
    const roles = buildAggregate(docs, vocab, 'roles', core)
    expect(cellText('roles', roles.get('gemini', 'introduced')!, 'roles')).toBe('4')
  })

  it('summarises a cell in documents and its top role', () => {
    expect(cellSummary({ docs: 1, roles: { mentioned: 2 } })).toBe('1 document · top role mentioned 2/4')
    expect(cellSummary({ docs: 3, roles: { introduced: 4, mentioned: 4 } })).toBe('3 documents · top role introduced 4/4')
  })

  it('formats big counts compactly', () => {
    expect(compact(7)).toBe('7')
    expect(compact(999)).toBe('999')
    expect(compact(3788)).toBe('3.8k')
    expect(compact(22480)).toBe('22k')
  })
})
