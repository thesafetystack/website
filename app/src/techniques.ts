// The pure half of `#/techniques` — the row tree over the technique grouping, the two model column
// sets, and the cell fold. TechniquesPage renders what this file computes (tests/techniques.test.ts
// checks it against the committed fixture without a DOM).
//
// Counting rule. A cell (row R, column C) counts the DISTINCT documents that
//  (a) count for C under the matrix's rule: the model annotation gives a model of C a role at strength
//      1 or more (`mentioned >= 1`); named derivatives (variant models) are not counted. For a model-family
//      column, C is a top-level node of the catalogue and its whole subtree; for a maker column, any
//      model whose maker is C (its own makers, or those of its nearest ancestor that has any; a joint
//      release counts for each). `_other` takes a document with a model under any other root, or a
//      model of another maker or of none. The fold reads the matrix's own per-document fold
//      (`docNodeRoles`, catalogue rows only, and `ancestorClosure`), so a family column's total is the matrix's
//      row total for that family.
//  (b) carry a technique of R: under rule `any` the technique has a row in the document (every row has
//      `mentioned >= 1`), under rule `used` the row has `used >= 2` and is not flagged
//      quote_unverified (the release's format notes advise leaving such rows out of claims about a
//      document's own use; `any` still counts them). Rows of group nodes (generic mentions of a field)
//      are not in the technique rows at all, so they are never counted.
// A group, family or kind row counts distinct documents over its member techniques: it is a union,
// never a sum of its children. One pass over the documents computes every row of every level, so the
// row-level switch (groups / families) and expanding a row cost no recomputation; the fold is
// memoised per (column set, rule).

import type { Core, DocRow } from './contracts'
import { ancestorClosure } from './matrix'
import { VARIANTS_NOT_COUNTED } from './rollup'
import type { DocTechRows, Techniques } from './techContracts'
import type { VocabIndex } from './vocab'

export const USED_MIN = 2

export type RowLevel = 'kind' | 'family' | 'group' | 'technique'
/** The top level of the rows under the kind headings. */
export type TopLevel = 'groups' | 'families'
export type ColumnSet = 'families' | 'makers'
export type Rule = 'any' | 'used'

export const OTHER = '_other'

export const KIND_LABEL: Record<string, string> = {
  intervention: 'Interventions',
  monitoring: 'Monitoring',
  assessment: 'Assessments',
}

export const RULES: readonly { key: Rule; label: string; note: string }[] = [
  {
    key: 'any',
    label: 'Any role',
    note: 'the document has a row for the technique, in any role (it is at least mentioned)',
  },
  {
    key: 'used',
    label: 'Used in own work',
    note: 'the document’s own work uses the technique, strength 2 or more of 4 (the dataset card’s own recipe), from rows not flagged quote_unverified',
  },
]

// --- the row tree --------------------------------------------------------------------------------------

export interface TechNode {
  /** level-qualified key, unique over all levels (a family and a group can share an id) */
  key: string
  id: string
  level: RowLevel
  short: string
  name: string
  definition: string | null
  kind: string
  /** child keys, in file order (technique children are reordered by count at render time) */
  children: string[]
  /** technique indexes under this node (itself only, for a technique) */
  members: number[]
}

export interface TechTree {
  nodes: Map<string, TechNode>
  kinds: string[]
  /** technique index -> the keys of every row it belongs to: kind, family, group, technique */
  chain: string[][]
  /** row key -> dense index into the fold's arrays */
  index: Map<string, number>
  keys: string[]
}

export function rowKey(level: RowLevel, id: string): string {
  return `${level}:${id}`
}

const treeMemo = new WeakMap<Techniques, TechTree>()

export function buildTechTree(t: Techniques): TechTree {
  const hit = treeMemo.get(t)
  if (hit) return hit
  const nodes = new Map<string, TechNode>()
  const add = (n: TechNode) => nodes.set(n.key, n)
  for (const kind of t.kinds) {
    add({
      key: rowKey('kind', kind),
      id: kind,
      level: 'kind',
      short: KIND_LABEL[kind] ?? kind,
      name: KIND_LABEL[kind] ?? kind,
      definition: null,
      kind,
      children: [],
      members: [],
    })
  }
  for (const f of t.families) {
    add({ key: rowKey('family', f.id), id: f.id, level: 'family', short: f.short, name: f.name, definition: f.definition, kind: f.kind, children: [], members: [] })
    nodes.get(rowKey('kind', f.kind))?.children.push(rowKey('family', f.id))
  }
  for (const g of t.groups) {
    add({ key: rowKey('group', g.id), id: g.id, level: 'group', short: g.short, name: g.name, definition: g.definition, kind: g.kind, children: [], members: [] })
    nodes.get(rowKey('family', g.family))?.children.push(rowKey('group', g.id))
  }
  const familyOf = new Map(t.groups.map((g) => [g.id, g.family]))
  const chain: string[][] = []
  t.techniques.forEach((x, i) => {
    const key = rowKey('technique', x.id)
    add({ key, id: x.id, level: 'technique', short: x.name, name: x.name, definition: null, kind: x.kind, children: [], members: [i] })
    const g = rowKey('group', x.group)
    const f = rowKey('family', familyOf.get(x.group) ?? '')
    const k = rowKey('kind', x.kind)
    nodes.get(g)?.children.push(key)
    for (const r of [k, f, g]) nodes.get(r)?.members.push(i)
    chain.push([k, f, g, key])
  })
  const keys = [...nodes.keys()]
  const tree = { nodes, kinds: t.kinds, chain, index: new Map(keys.map((k, i) => [k, i])), keys }
  treeMemo.set(t, tree)
  return tree
}

export interface VisibleRow {
  key: string
  depth: number
  /** true when the row has children at the current level */
  expandable: boolean
}

/** The rows on screen: per kind its heading row, then the top level (groups, or families) and the
 *  expanded rows below. Techniques sort by their documents under the current rule (most first); every
 *  other level keeps the grouping file's order. */
export function visibleRows(
  tree: TechTree,
  level: TopLevel,
  expanded: ReadonlySet<string>,
  rowTotal: (key: string) => number,
): VisibleRow[] {
  const out: VisibleRow[] = []
  const emit = (key: string, depth: number) => {
    const node = tree.nodes.get(key)
    if (!node) return
    out.push({ key, depth, expandable: node.children.length > 0 })
    if (!expanded.has(key)) return
    for (const child of childrenOf(tree, node, rowTotal)) emit(child, depth + 1)
  }
  for (const kind of tree.kinds) {
    const k = tree.nodes.get(rowKey('kind', kind))
    if (!k) continue
    out.push({ key: k.key, depth: 0, expandable: false })
    const tops =
      level === 'families'
        ? k.children
        : k.children.flatMap((f) => tree.nodes.get(f)?.children ?? [])
    for (const top of tops) emit(top, 1)
  }
  return out
}

function childrenOf(tree: TechTree, node: TechNode, rowTotal: (key: string) => number): string[] {
  if (node.level !== 'group') return node.children
  const name = (k: string) => tree.nodes.get(k)?.name ?? k
  return [...node.children].sort((a, b) => rowTotal(b) - rowTotal(a) || name(a).localeCompare(name(b)))
}

// --- the columns ---------------------------------------------------------------------------------------

export interface TechColumn {
  key: string
  label: string
  /** documents the export counted for the column (all documents, with or without a technique) */
  docs: number
  title: string
}

export function techColumns(t: Techniques, set: ColumnSet): TechColumn[] {
  return t.model_columns[set].map((c) => ({
    ...c,
    title:
      c.key === OTHER
        ? set === 'families'
          ? 'Documents with a model under any other top-level family of the catalogue.'
          : 'Documents with a model whose maker is not among the columns before, or that has no maker recorded.'
        : set === 'families'
          ? `Documents with ${c.label} or any model under it in the catalogue. ${VARIANTS_NOT_COUNTED}`
          : `Documents with a model made by ${c.label} (the model's maker, or its nearest ancestor's).`,
  }))
}

const makerMemo = new WeakMap<VocabIndex, Map<string, readonly string[]>>()

/** Node -> its makers, or those of its nearest ancestor that has any; [] when none on the chain. */
export function effectiveMakers(idx: VocabIndex): (id: string) => readonly string[] {
  let memo = makerMemo.get(idx)
  if (!memo) {
    memo = new Map()
    makerMemo.set(idx, memo)
  }
  const cache = memo
  const closure = ancestorClosure(idx)
  return (id) => {
    const hit = cache.get(id)
    if (hit) return hit
    let out: readonly string[] = []
    for (const a of closure(id)) {
      const m = idx.byId.get(a)?.maker ?? []
      if (m.length > 0) {
        out = m
        break
      }
    }
    cache.set(id, out)
    return out
  }
}

/** Which columns of the set one document counts for, as indexes into `cols` (each at most once). */
export function columnResolver(
  idx: VocabIndex,
  set: ColumnSet,
  cols: readonly { key: string }[],
): (doc: DocRow) => number[] {
  const at = new Map(cols.map((c, i) => [c.key, i]))
  const other = at.get(OTHER)
  const closure = ancestorClosure(idx)
  const makers = effectiveMakers(idx)

  // Fast path: when there are at most 30 columns (families = 13, makers = 11), resolve each node to a
  // bitmask once and avoid allocating a Set per document across 40k+ rows.
  if (cols.length <= 30) {
    const nodeMask = new Map<string, number>()
    const maskForNode = (node: string): number => {
      const hit = nodeMask.get(node)
      if (hit !== undefined) return hit
      let mask = 0
      if (set === 'families') {
        const chain = closure(node)
        const root = chain[chain.length - 1]
        const i = at.get(root)
        if (i !== undefined) mask |= 1 << i
        else if (other !== undefined) mask |= 1 << other
      } else {
        const ms = makers(node)
        if (ms.length === 0 && other !== undefined) mask |= 1 << other
        for (let k = 0; k < ms.length; k++) {
          const i = at.get(ms[k])
          if (i !== undefined) mask |= 1 << i
          else if (other !== undefined) mask |= 1 << other
        }
      }
      nodeMask.set(node, mask)
      return mask
    }

    const maskToList = new Map<number, number[]>()
    const EMPTY: number[] = []
    return (doc) => {
      let mask = 0
      for (const node in doc.r) mask |= maskForNode(node)
      if (mask === 0) return EMPTY
      let list = maskToList.get(mask)
      if (!list) {
        list = []
        for (let i = 0; i < cols.length; i++) if (mask & (1 << i)) list.push(i)
        maskToList.set(mask, list)
      }
      return list
    }
  }

  return (doc) => {
    const hit = new Set<number>()
    for (const node in doc.r) {
      if (set === 'families') {
        const chain = closure(node)
        const root = chain[chain.length - 1]
        const i = at.get(root)
        if (i !== undefined) hit.add(i)
        else if (other !== undefined) hit.add(other)
      } else {
        const ms = makers(node)
        if (ms.length === 0 && other !== undefined) hit.add(other)
        for (const m of ms) {
          const i = at.get(m)
          if (i !== undefined) hit.add(i)
          else if (other !== undefined) hit.add(other)
        }
      }
    }
    return [...hit]
  }
}

// --- the fold ------------------------------------------------------------------------------------------

/** Does one technique row count under the rule? `used` leaves out rows flagged quote_unverified. */
export function carries(rule: Rule): (row: { mentioned: number; used: number; unverified: boolean }) => boolean {
  return rule === 'used' ? (r) => r.used >= USED_MIN && !r.unverified : (r) => r.mentioned >= 1
}

export interface TechFold {
  rule: Rule
  set: ColumnSet
  cols: number
  /** documents per (row index, column index), row-major */
  cells: Int32Array
  /** documents carrying a technique of the row, with any model or none */
  rowTotals: Int32Array
  /** documents counting for the column */
  colTotals: Int32Array
  /** documents carrying any technique under the rule */
  docsWithTechnique: number
  get(rowKey: string, col: number): number
  rowTotal(rowKey: string): number
}

/** One pass over the documents: for each, its columns and the set of rows (all levels) it carries a
 *  technique of; every (row, column) pair of the two sets is one document. A stamp array keeps each
 *  row once per document, which is what makes a parent row a union rather than a sum. */
export function buildTechFold(
  docs: readonly DocRow[],
  techRows: readonly DocTechRows[],
  tree: TechTree,
  columnsOf: (doc: DocRow) => number[],
  ncols: number,
  rule: Rule,
  set: ColumnSet,
): TechFold {
  if (techRows.length !== docs.length) {
    throw new Error(`technique rows for ${techRows.length} documents, ${docs.length} document rows`)
  }
  const nrows = tree.keys.length
  const chainIdx = tree.chain.map((c) => c.map((k) => tree.index.get(k) as number))
  const cells = new Int32Array(nrows * ncols)
  const rowTotals = new Int32Array(nrows)
  const colTotals = new Int32Array(ncols)
  const stamp = new Int32Array(nrows).fill(-1)
  const take = carries(rule)
  const carried: number[] = []
  let withTech = 0
  for (let d = 0; d < docs.length; d++) {
    const cols = columnsOf(docs[d])
    for (const c of cols) colTotals[c] += 1
    carried.length = 0
    for (const row of techRows[d]) {
      if (!take(row)) continue
      for (const r of chainIdx[row.t]) {
        if (stamp[r] === d) continue
        stamp[r] = d
        carried.push(r)
      }
    }
    if (carried.length === 0) continue
    withTech += 1
    for (const r of carried) {
      rowTotals[r] += 1
      const base = r * ncols
      for (const c of cols) cells[base + c] += 1
    }
  }
  const at = (key: string) => tree.index.get(key)
  return {
    rule,
    set,
    cols: ncols,
    cells,
    rowTotals,
    colTotals,
    docsWithTechnique: withTech,
    get: (key, col) => {
      const r = at(key)
      return r === undefined ? 0 : cells[r * ncols + col]
    },
    rowTotal: (key) => {
      const r = at(key)
      return r === undefined ? 0 : rowTotals[r]
    },
  }
}

/** The fold for (column set, rule), memoised per (docs, technique rows, techniques file); the row
 *  level is not part of the key because every level comes out of the same pass. */
const foldMemo = new WeakMap<readonly DocTechRows[], Map<string, TechFold>>()

export function techFold(
  core: Pick<Core, 'vocab'>,
  idx: VocabIndex,
  docs: readonly DocRow[],
  techRows: readonly DocTechRows[],
  techniques: Techniques,
  set: ColumnSet,
  rule: Rule,
): TechFold {
  void core
  let memo = foldMemo.get(techRows)
  if (!memo) {
    memo = new Map()
    foldMemo.set(techRows, memo)
  }
  const key = `${set}|${rule}`
  const hit = memo.get(key)
  if (hit) return hit
  const cols = techColumns(techniques, set)
  const fold = buildTechFold(docs, techRows, buildTechTree(techniques), columnResolver(idx, set, cols), cols.length, rule, set)
  memo.set(key, fold)
  return fold
}

/** One document of a cell, with the techniques of the row it carries under the rule (indexes, in the
 *  document's own row order). */
export interface TechCellDoc {
  doc: DocRow
  techniques: number[]
}

/** The documents of one cell, in corpus order — what the drawer lists. Same membership rule as the
 *  fold, so the list length is the cell's count. */
export function techCellDocs(
  docs: readonly DocRow[],
  techRows: readonly DocTechRows[],
  tree: TechTree,
  columnsOf: (doc: DocRow) => number[],
  rule: Rule,
  rowKeyWanted: string,
  col: number,
): TechCellDoc[] {
  const members = new Set(tree.nodes.get(rowKeyWanted)?.members ?? [])
  const take = carries(rule)
  const out: TechCellDoc[] = []
  for (let d = 0; d < docs.length; d++) {
    const hits = techRows[d].filter((r) => members.has(r.t) && take(r)).map((r) => r.t)
    if (hits.length === 0) continue
    if (!columnsOf(docs[d]).includes(col)) continue
    out.push({ doc: docs[d], techniques: [...new Set(hits)] })
  }
  return out
}

/** The busiest cell among the given rows — the shading's top end. */
export function techCellMax(fold: TechFold, tree: TechTree, rows: readonly { key: string }[]): number {
  let max = 0
  for (const r of rows) {
    const i = tree.index.get(r.key)
    if (i === undefined) continue
    for (let c = 0; c < fold.cols; c++) max = Math.max(max, fold.cells[i * fold.cols + c])
  }
  return max
}
