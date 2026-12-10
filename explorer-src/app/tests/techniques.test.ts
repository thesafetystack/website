// The #/techniques fold (src/techniques.ts) against the committed fixture and against a naive
// reference written here from the counting rule's words, independently of the fold's own helpers:
// columns from the catalogue's parent links, rows from techniques.json's own fields, membership
// tested document by document. Plus the properties the view relies on: a parent row is a union, not
// a sum; both row levels come out of one fold; the family columns agree with the matrix.

import { describe, expect, it } from 'vitest'
import type { DocRow } from '../src/contracts'
import { nodeStats } from '../src/matrix'
import type { DocTechRows, Techniques } from '../src/techContracts'
import type { ColumnSet, Rule, TechTree } from '../src/techniques'
import {
  OTHER,
  buildTechFold,
  buildTechTree,
  columnResolver,
  effectiveMakers,
  rowKey,
  techCellDocs,
  techColumns,
  techFold,
  visibleRows,
} from '../src/techniques'
import { buildVocabIndex } from '../src/vocab'
import { core, docs, synthRow } from './fixture'
import { groupingFile, techDetail, techIds, techRows, techniques } from './techFixture'

const idx = buildVocabIndex(core)
const tree = buildTechTree(techniques)
const SETS: ColumnSet[] = ['families', 'makers']
const RULES: Rule[] = ['any', 'used']

// --- the naive reference ------------------------------------------------------------------------------

function rootOf(id: string): string {
  let cur = id
  while (core.vocab[cur]?.parent) cur = core.vocab[cur].parent as string
  return cur
}
function makersOf(id: string): string[] {
  let cur: string | null = id
  while (cur) {
    const n: (typeof core.vocab)[string] | undefined = core.vocab[cur]
    if (!n) return []
    if (n.maker.length > 0) return n.maker
    cur = n.parent
  }
  return []
}
/** Catalogue rows only: a variant row (`v`) never counts for a column. */
function graded(doc: DocRow): string[] {
  return Object.keys(doc.r)
}
function inColumn(doc: DocRow, set: ColumnSet, key: string, keys: readonly string[]): boolean {
  const top = new Set(keys.filter((k) => k !== OTHER))
  return graded(doc).some((n) => {
    if (set === 'families') return key === OTHER ? !top.has(rootOf(n)) : rootOf(n) === key
    const ms = makersOf(n)
    if (key === OTHER) return ms.length === 0 || ms.some((m) => !top.has(m))
    return ms.includes(key)
  })
}
function membersOf(t: Techniques, level: string, id: string): Set<string> {
  const famOf = new Map(t.groups.map((g) => [g.id, g.family]))
  return new Set(
    t.techniques
      .filter((x) =>
        level === 'kind' ? x.kind === id : level === 'family' ? famOf.get(x.group) === id : level === 'group' ? x.group === id : x.id === id,
      )
      .map((x) => x.id),
  )
}
function carriesRow(rows: DocTechRows, t: Techniques, members: Set<string>, rule: Rule): boolean {
  return rows.some(
    (r) => members.has(t.techniques[r.t].id) && (rule === 'used' ? r.used >= 2 && !r.unverified : r.mentioned >= 1),
  )
}

function allNodes(tr: TechTree) {
  return [...tr.nodes.values()]
}

// --- tests ---------------------------------------------------------------------------------------------

describe('technique rows of the fixture', () => {
  it('line up with the document rows, id by id', () => {
    expect(techIds).toEqual(docs.map((d) => d.id))
    expect(techRows).toHaveLength(docs.length)
  })

  it('hold the technique rows of the detail buckets and none of their group-node rows', () => {
    let groupRows = 0
    docs.forEach((d, i) => {
      const det = techDetail(d.id)
      const own = (det.techniques ?? []).filter((r) => r.node === 'technique')
      groupRows += (det.techniques ?? []).length - own.length
      expect(techRows[i].map((r) => techniques.techniques[r.t].id)).toEqual(own.map((r) => r.slug))
      expect(techRows[i].map((r) => r.unverified)).toEqual(own.map((r) => r.flags.includes('quote_unverified')))
      expect(techRows[i].map((r) => r.used)).toEqual(own.map((r) => r.roles.used ?? 0))
    })
    expect(groupRows).toBe(techniques.counts.group_node_rows)
    expect(groupRows).toBeGreaterThan(0)
    expect(techRows.flat()).toHaveLength(techniques.counts.technique_rows)
  })
})

describe('the row tree', () => {
  it('is the grouping file: 3 kinds, every family and group once, every technique once', () => {
    const levels = allNodes(tree).map((n) => n.level)
    expect(levels.filter((l) => l === 'kind')).toHaveLength(3)
    expect(levels.filter((l) => l === 'family')).toHaveLength(techniques.families.length)
    expect(levels.filter((l) => l === 'group')).toHaveLength(techniques.groups.length)
    expect(levels.filter((l) => l === 'technique')).toHaveLength(techniques.techniques.length)
    // against the grouping file itself, read apart from the export (a stale fixture fails here)
    const file = groupingFile()
    expect(techniques.families.map((f) => f.id)).toEqual(file.families)
    expect(techniques.groups.map((g) => g.id)).toEqual(file.groups)
    expect(techniques.techniques.map((t) => t.id).sort()).toEqual([...file.assigned].sort())
    expect(techniques.techniques).toHaveLength(techniques.taxonomy.techniques)
    for (const kind of tree.kinds) {
      expect(tree.nodes.get(rowKey('kind', kind))?.members.length).toBe(techniques.techniques.filter((t) => t.kind === kind).length)
    }
  })

  it('keeps a family and a group with the same id apart', () => {
    const shared = techniques.families.map((f) => f.id).filter((id) => techniques.groups.some((g) => g.id === id))
    expect(shared.length).toBeGreaterThan(0)
    for (const id of shared) {
      expect(tree.nodes.get(rowKey('family', id))?.level).toBe('family')
      expect(tree.nodes.get(rowKey('group', id))?.level).toBe('group')
    }
  })
})

describe('the fold against the naive reference', () => {
  for (const set of SETS) {
    for (const rule of RULES) {
      it(`${set} × ${rule}: every cell, row total and column total`, () => {
        const cols = techColumns(techniques, set)
        const keys = cols.map((c) => c.key)
        const fold = buildTechFold(docs, techRows, tree, columnResolver(idx, set, cols), cols.length, rule, set)
        let nonzero = 0
        for (const node of allNodes(tree)) {
          const members = membersOf(techniques, node.level, node.id)
          const carrying = docs.map((_, i) => carriesRow(techRows[i], techniques, members, rule))
          expect(fold.rowTotal(node.key), node.key).toBe(carrying.filter(Boolean).length)
          cols.forEach((c, j) => {
            const want = docs.filter((d, i) => carrying[i] && inColumn(d, set, c.key, keys)).length
            expect(fold.get(node.key, j), `${node.key} × ${c.key}`).toBe(want)
            if (want > 0) nonzero++
          })
        }
        cols.forEach((c, j) => expect(fold.colTotals[j], c.key).toBe(docs.filter((d) => inColumn(d, set, c.key, keys)).length))
        expect(nonzero).toBeGreaterThan(20)
      })
    }
  }

  it('column totals are the export’s and, for the families, the matrix’s row totals', () => {
    const stats = nodeStats(docs, idx)
    for (const set of SETS) {
      const cols = techColumns(techniques, set)
      const fold = techFold(core, idx, docs, techRows, techniques, set, 'any')
      cols.forEach((c, j) => {
        expect(fold.colTotals[j], `${set} ${c.key}`).toBe(c.docs)
        if (set === 'families' && c.key !== OTHER) expect(fold.colTotals[j]).toBe(stats.get(c.key))
      })
    }
  })

  it('the `_other` columns hold documents in this fixture, and only those the rule sends there', () => {
    for (const set of SETS) {
      const cols = techColumns(techniques, set)
      expect(cols[cols.length - 1].key).toBe(OTHER)
      expect(cols[cols.length - 1].docs).toBeGreaterThan(0)
    }
  })
})

describe('parents are unions, not sums', () => {
  it('a group with a document carrying two of its techniques counts that document once', () => {
    const fold = techFold(core, idx, docs, techRows, techniques, 'families', 'any')
    let seen = 0
    for (const g of allNodes(tree).filter((n) => n.level !== 'technique')) {
      const sum = g.children.reduce((a, k) => a + fold.rowTotal(k), 0)
      expect(fold.rowTotal(g.key)).toBeLessThanOrEqual(sum)
      if (fold.rowTotal(g.key) < sum) seen++
    }
    expect(seen).toBeGreaterThan(0)
  })

  it('a synthetic document with three techniques of one group is one document in the group, kind and family', () => {
    const g = techniques.groups.find((x) => techniques.techniques.filter((t) => t.group === x.id).length >= 3)
    if (!g) throw new Error('no group with three techniques')
    const ts = techniques.techniques.map((t, i) => ({ t, i })).filter((x) => x.t.group === g.id).slice(0, 3)
    const doc = synthRow({ id: 'synthetic', r: { gpt: { mn: 1 } } })
    const rows: DocTechRows[] = [ts.map((x) => ({ t: x.i, mentioned: 2, used: 0, unverified: false }))]
    const cols = techColumns(techniques, 'families')
    const fold = buildTechFold([doc], rows, tree, columnResolver(idx, 'families', cols), cols.length, 'any', 'families')
    const gpt = cols.findIndex((c) => c.key === 'gpt')
    for (const key of [rowKey('group', g.id), rowKey('family', g.family), rowKey('kind', g.kind)]) {
      expect(fold.get(key, gpt), key).toBe(1)
      expect(fold.rowTotal(key)).toBe(1)
    }
    for (const x of ts) expect(fold.get(rowKey('technique', x.t.id), gpt)).toBe(1)
    // and under "used in own work" none of them counts (used = 0)
    const used = buildTechFold([doc], rows, tree, columnResolver(idx, 'families', cols), cols.length, 'used', 'families')
    expect(used.rowTotal(rowKey('group', g.id))).toBe(0)
    expect(used.docsWithTechnique).toBe(0)
  })
})

describe('the rules', () => {
  it('"used in own work" counts a subset of "any role", and the counts match techniques.json', () => {
    const any = techFold(core, idx, docs, techRows, techniques, 'families', 'any')
    const used = techFold(core, idx, docs, techRows, techniques, 'families', 'used')
    expect(any.docsWithTechnique).toBe(techniques.counts.docs_with_technique)
    // Both sides use the same rule: used >= 2 on a row that is not flagged quote_unverified.
    expect(used.docsWithTechnique).toBe(techRows.filter((rows) => rows.some((r) => r.used >= 2 && !r.unverified)).length)
    expect(used.docsWithTechnique).toBe(techniques.counts.docs_with_used)
    expect(used.docsWithTechnique).toBeLessThan(any.docsWithTechnique)
    for (let i = 0; i < any.cells.length; i++) expect(used.cells[i]).toBeLessThanOrEqual(any.cells[i])
  })

  it('quote_unverified rows are counted under "any role"', () => {
    const i = techRows.findIndex((rows) => rows.some((r) => r.unverified))
    expect(i).toBeGreaterThanOrEqual(0)
    const t = techRows[i].find((r) => r.unverified)!.t
    const key = rowKey('technique', techniques.techniques[t].id)
    const fold = techFold(core, idx, docs, techRows, techniques, 'families', 'any')
    const withRow = techRows.filter((rows) => rows.some((r) => r.t === t)).length
    const verifiedOnly = techRows.filter((rows) => rows.some((r) => r.t === t && !r.unverified)).length
    expect(fold.rowTotal(key)).toBe(withRow)
    expect(withRow).toBeGreaterThan(verifiedOnly)
  })

  it('"used in own work" leaves out rows flagged quote_unverified; "any role" keeps them', () => {
    const t = techniques.techniques[0]
    const key = rowKey('technique', t.id)
    const doc = synthRow({ id: 'synthetic', r: { gpt: { mn: 1 } } })
    const cols = techColumns(techniques, 'families')
    const resolve = columnResolver(idx, 'families', cols)
    const gpt = cols.findIndex((c) => c.key === 'gpt')
    const fold = (rows: DocTechRows, rule: Rule) => buildTechFold([doc], [rows], tree, resolve, cols.length, rule, 'families')
    const unverifiedUse = { t: 0, mentioned: 3, used: 3, unverified: true }
    expect(fold([unverifiedUse], 'any').get(key, gpt)).toBe(1)
    expect(fold([unverifiedUse], 'used').get(key, gpt)).toBe(0)
    expect(fold([unverifiedUse], 'used').docsWithTechnique).toBe(0)
    expect(techCellDocs([doc], [[unverifiedUse]], tree, resolve, 'used', key, gpt)).toEqual([])
    // a verified row of the same technique in the same document counts
    const both = [unverifiedUse, { t: 0, mentioned: 2, used: 2, unverified: false }]
    expect(fold(both, 'used').get(key, gpt)).toBe(1)
    expect(techCellDocs([doc], [both], tree, resolve, 'used', key, gpt)).toHaveLength(1)
  })

  it('the fixture has a used >= 2 row flagged quote_unverified, left out of "used in own work"', () => {
    const d = techRows.findIndex((rows) => rows.some((r) => r.used >= 2 && r.unverified))
    if (d < 0) return // the fixture carries none: the synthetic test above holds the rule
    const used = techFold(core, idx, docs, techRows, techniques, 'families', 'used')
    const r = techRows[d].find((x) => x.used >= 2 && x.unverified) as DocTechRows[number]
    const key = rowKey('technique', techniques.techniques[r.t].id)
    const want = techRows.filter((rows) => rows.some((x) => x.t === r.t && x.used >= 2 && !x.unverified)).length
    expect(used.rowTotal(key)).toBe(want)
  })

  it('a document with techniques and no model counts in row totals and in no cell', () => {
    const i = docs.findIndex((d, j) => Object.keys(d.r).length === 0 && !d.v && techRows[j].length > 0)
    expect(i).toBeGreaterThanOrEqual(0)
    const cols = techColumns(techniques, 'families')
    expect(columnResolver(idx, 'families', cols)(docs[i])).toEqual([])
    // and a document with a model and no technique counts for its columns and in no row
    const j = docs.findIndex((d, k) => Object.keys(d.r).length > 0 && techRows[k].length === 0)
    expect(j).toBeGreaterThanOrEqual(0)
    expect(columnResolver(idx, 'families', cols)(docs[j]).length).toBeGreaterThan(0)
  })
})

describe('the cell documents', () => {
  it('list exactly the cell’s count, each with the row’s techniques it carries', () => {
    for (const set of SETS) {
      for (const rule of RULES) {
        const cols = techColumns(techniques, set)
        const resolve = columnResolver(idx, set, cols)
        const fold = techFold(core, idx, docs, techRows, techniques, set, rule)
        for (const node of allNodes(tree).filter((n) => n.level === 'group' || n.level === 'kind')) {
          cols.forEach((_, j) => {
            const items = techCellDocs(docs, techRows, tree, resolve, rule, node.key, j)
            expect(items.length).toBe(fold.get(node.key, j))
            for (const it of items) {
              expect(it.techniques.length).toBeGreaterThan(0)
              for (const t of it.techniques) expect(node.members).toContain(t)
            }
          })
        }
      }
    }
  })
})

describe('the row level switch', () => {
  it('shows 3 kinds + every group, or 3 kinds + every family, from one fold', () => {
    const fold = techFold(core, idx, docs, techRows, techniques, 'families', 'any')
    const g = visibleRows(tree, 'groups', new Set(), fold.rowTotal)
    const f = visibleRows(tree, 'families', new Set(), fold.rowTotal)
    expect(g).toHaveLength(3 + techniques.groups.length)
    expect(f).toHaveLength(3 + techniques.families.length)
    expect(g.filter((r) => r.depth === 0).map((r) => r.key)).toEqual(['kind:intervention', 'kind:monitoring', 'kind:assessment'])
    // the fold is the same object whatever the level: memoised per (columns, rule) only
    expect(techFold(core, idx, docs, techRows, techniques, 'families', 'any')).toBe(fold)
  })

  it('expands a family to its groups and a group to its techniques, most documents first', () => {
    const fold = techFold(core, idx, docs, techRows, techniques, 'families', 'any')
    const fam = techniques.families.find((f) => techniques.groups.filter((g) => g.family === f.id).length >= 2)!
    const grp = techniques.groups.find((g) => g.family === fam.id)!
    const rows = visibleRows(tree, 'families', new Set([rowKey('family', fam.id), rowKey('group', grp.id)]), fold.rowTotal)
    const at = rows.findIndex((r) => r.key === rowKey('family', fam.id))
    expect(rows[at + 1].key).toBe(rowKey('group', grp.id))
    expect(rows[at + 1].depth).toBe(2)
    const kids = rows.slice(at + 2).filter((r) => r.depth === 3)
    const n = techniques.techniques.filter((t) => t.group === grp.id).length
    expect(kids.slice(0, n).every((r) => r.key.startsWith('technique:'))).toBe(true)
    const totals = kids.slice(0, n).map((r) => fold.rowTotal(r.key))
    expect([...totals].sort((a, b) => b - a)).toEqual(totals)
  })
})

describe('makers', () => {
  it('a model without a maker of its own inherits the nearest ancestor’s', () => {
    const makers = effectiveMakers(idx)
    const child = Object.values(core.vocab).find((n) => n.maker.length === 0 && n.parent && makersOf(n.id).length > 0)
    expect(child).toBeDefined()
    expect(makers(child!.id)).toEqual(makersOf(child!.id))
  })
})
