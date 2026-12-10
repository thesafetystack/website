// The pure half of `#/` — the row tree, the column axes, the cell fold and the lenses. MatrixPage
// renders what this file computes; keeping them apart is what lets the aggregation be tested against
// the committed fixture without a DOM (tests/matrix.test.ts).
//
// Counting rule (stated in the matrix caption and on the model page, `rollup.COUNTING_RULE`): a
// document counts for a row when its annotation gives the row's node, or a node below it in the
// catalogue, a role at strength 1 or more (`mentioned >= 1`); named derivatives (`variant_models`)
// are not counted (the document page lists them). Candidates
// with every role 0 are not in the rows at all, so they can never be counted. Cells and row totals
// count DOCUMENTS: a document that grades three Llama models is one document in the Llama row.
//
// Two things here do not follow from the shared helpers and are the reason this file exists:
//
//  - On the roles axis a document's columns depend on the ROW: a document carrying `built_on` on a
//    Llama node and only `mentioned` on a GPT node must land in (llama, built_on) and not in
//    (gpt, built_on). `colsFor` takes the row's own signal, never the document's union of roles.
//  - A matrix row is a SUBTREE (a collapsed family row stands for everything under it), so the fold
//    merges every node of the row's subtree, by max per role, before the roles of a cell are decided.
//
// Scale: 43,826 documents, 1,877 catalogue nodes. The per-document fold (`rowSignals`) is computed
// once per document and memoised, the ancestor closure once per catalogue; an axis switch is then one
// pass over the memoised folds, and opening a cell is one filter over them (`cellDocs`).

import type { Core, DocRow } from './contracts'
import type { CellPaint, Lens, RolesMap } from './palette'
import { EMPTY_PAINT, ROLES, ROLE_ABBR, ROLE_GLOSS, isRole, paintDensity, paintRoleMix, rolePrecedence } from './palette'
import type { Aggregate } from './rollup'
import { docNodeRoles, mergeMax, orgColumnResolver } from './rollup'
import type { VocabIndex } from './vocab'

// --- lenses -------------------------------------------------------------------------------------------

export type LensKey = 'docs' | 'roles'

export interface LensDef {
  key: LensKey
  label: string
  /** what the colour means, shown next to the selector */
  note: string
}

export const LENSES: readonly LensDef[] = [
  { key: 'docs', label: 'documents', note: 'documents per cell, shaded on a log scale' },
  { key: 'roles', label: 'role mix', note: 'the highest-precedence role in the cell, shaded by its strength' },
]

// --- column axes ------------------------------------------------------------------------------------

export type ColumnAxis = 'roles' | 'doctypes' | 'orgs'

/** The document-type axis: the bibliographic providers' `doc_type`, grouped. `other` takes every
 *  type not listed and documents with no type given. */
export const DOC_TYPE_GROUPS: readonly { key: string; label: string; types: readonly string[] }[] = [
  { key: 'preprint', label: 'preprint', types: ['preprint'] },
  { key: 'paper', label: 'paper', types: ['paper', 'conference', 'journal'] },
  { key: 'forum_post', label: 'forum post', types: ['forum_post'] },
  { key: 'lab_blog', label: 'lab blog', types: ['lab_blog'] },
  { key: 'card', label: 'card', types: ['system_card', 'model_card'] },
  { key: 'other', label: 'other', types: [] },
]

const GROUP_OF_TYPE = new Map<string, string>(
  DOC_TYPE_GROUPS.flatMap((g) => g.types.map((t) => [t, g.key] as const)),
)

/** A document's column on the document-type axis. */
export function docTypeGroup(ty: string | null): string {
  return (ty !== null && GROUP_OF_TYPE.get(ty)) || 'other'
}

export interface ColumnDef {
  key: string
  label: string
  title: string
}

export function columns(axis: ColumnAxis, core: Pick<Core, 'org_columns'>): ColumnDef[] {
  if (axis === 'roles') {
    // Column headers carry the DISPLAY abbreviation, not the two-letter code of the rows.
    return ROLES.map((role) => ({
      key: role,
      label: ROLE_ABBR[role],
      title: `${role} — ${ROLE_GLOSS[role]}\nThe column counts documents that give this role (strength 1 or more) to a model of the row.`,
    }))
  }
  if (axis === 'doctypes') {
    return DOC_TYPE_GROUPS.map((g) => ({
      key: g.key,
      label: g.label,
      title:
        g.types.length > 0
          ? `Document type as the bibliographic providers give it: ${g.types.join(', ')}.`
          : 'Every other document type, and documents with no type given.',
    }))
  }
  return core.org_columns.map((c) => ({
    key: c.key,
    label: c.label,
    title:
      `${c.rule}` +
      (c.kind === 'none' ? '' : '\nColumns overlap: a document counts under every column one of its organisations falls in.'),
  }))
}

// --- the catalogue tree -------------------------------------------------------------------------------

const closureMemo = new WeakMap<VocabIndex, Map<string, readonly string[]>>()

function closureMap(idx: VocabIndex): Map<string, readonly string[]> {
  let closure = closureMemo.get(idx)
  if (!closure) {
    closure = new Map()
    for (const id of idx.byId.keys()) {
      const chain: string[] = []
      const seen = new Set<string>()
      let cur: string | null | undefined = id
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        chain.push(cur)
        cur = idx.byId.get(cur)?.parent
      }
      closure.set(id, chain)
    }
    closureMemo.set(idx, closure)
  }
  return closure
}

/** Node → the node and every ancestor, for the whole catalogue, computed once per index. A node the
 *  catalogue does not contain maps to itself alone, which keeps it out of every row (rows come from
 *  the catalogue); `unknownNodes` surfaces that case instead of swallowing it. */
export function ancestorClosure(idx: VocabIndex): (id: string) => readonly string[] {
  const map = closureMap(idx)
  return (id) => map.get(id) ?? [id]
}

/** Node ids that documents carry but the catalogue in core.json does not contain. Empty on a sound
 *  export; if not, the document rows and core.json come from different catalogue versions and the
 *  matrix is quietly missing rows — so the page says so. */
export function unknownNodes(docs: readonly DocRow[], idx: VocabIndex): string[] {
  const out = new Set<string>()
  const byId = idx.byId
  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i]
    for (const node in doc.r) if (!byId.has(node)) out.add(node)
    if (doc.v) {
      for (const node in doc.v) if (!byId.has(node)) out.add(node)
    }
  }
  return [...out].sort()
}

const signalMemo = new WeakMap<VocabIndex, WeakMap<DocRow, ReadonlyMap<string, RolesMap>>>()

const EMPTY_SIGNALS: ReadonlyMap<string, RolesMap> = new Map()

/** What one document says about every row it falls in: row node → the roles of the row's subtree
 *  merged by max (catalogue rows only). The rows are the ancestor closure of the nodes the document grades.
 *  Memoised per (catalogue, document). */
export function rowSignals(idx: VocabIndex): (doc: DocRow) => ReadonlyMap<string, RolesMap> {
  let memo = signalMemo.get(idx)
  if (!memo) {
    memo = new WeakMap()
    signalMemo.set(idx, memo)
  }
  const cache = memo
  const chains = closureMap(idx)
  return (doc) => {
    const hit = cache.get(doc)
    if (hit) return hit
    const nodeRoles = docNodeRoles(doc)
    if (nodeRoles.size === 0) {
      cache.set(doc, EMPTY_SIGNALS)
      return EMPTY_SIGNALS
    }
    const out = new Map<string, RolesMap>()
    if (nodeRoles.size === 1) {
      for (const [node, roles] of nodeRoles) {
        const chain = chains.get(node)
        if (chain) for (let i = 0; i < chain.length; i++) out.set(chain[i], roles)
      }
      cache.set(doc, out)
      return out
    }
    let cloned: Set<string> | null = null
    for (const [node, roles] of nodeRoles) {
      const chain = chains.get(node)
      if (!chain) continue
      for (let i = 0; i < chain.length; i++) {
        const row = chain[i]
        const existing = out.get(row)
        if (!existing) {
          // Copy-on-conflict: share the read-only RolesMap directly unless a second node in the
          // same document also rolls up into this ancestor row.
          out.set(row, roles)
        } else if (existing !== roles) {
          if (cloned?.has(row)) {
            mergeMax(existing as Record<string, number>, roles)
          } else {
            const acc: Record<string, number> = { ...existing }
            mergeMax(acc, roles)
            out.set(row, acc)
            if (!cloned) cloned = new Set()
            cloned.add(row)
          }
        }
      }
    }
    cache.set(doc, out)
    return out
  }
}

/** Documents per catalogue node, rolled up over the subtree: the row totals. A document counts once
 *  per node in the ancestor closure of what it grades, so a family row and its model row can both
 *  hold the same document (that is what a rollup is). */
export function nodeStats(docs: readonly DocRow[], idx: VocabIndex): Map<string, number> {
  const signals = rowSignals(idx)
  const stats = new Map<string, number>()
  for (const doc of docs) {
    for (const row of signals(doc).keys()) stats.set(row, (stats.get(row) ?? 0) + 1)
  }
  return stats
}

export interface MatrixRow {
  id: string
  /** 0 = a root of the catalogue */
  depth: number
  /** children with documents; 0 means the row cannot be expanded */
  kids: number
  /** documents in the row's subtree (the row total) */
  count: number
}

/** The visible rows: the catalogue tree pruned to nodes with documents, roots at depth 0 and a
 *  node's children shown only when it is expanded (one `Set` of expanded ids, empty meaning all
 *  collapsed). Ordered by document count, descending; a parent's count is >= any child's (ancestor
 *  closure), so a live child can never appear under a pruned parent. */
export function buildRows(
  idx: VocabIndex,
  stats: ReadonlyMap<string, number>,
  expanded: ReadonlySet<string>,
): MatrixRow[] {
  const value = (id: string): number => stats.get(id) ?? 0
  const label = (id: string): string => idx.labels.get(id) ?? id
  const order = (a: string, b: string): number => value(b) - value(a) || label(a).localeCompare(label(b))
  const liveKids = (id: string): string[] =>
    (idx.children.get(id) ?? []).filter((c) => value(c) > 0).sort(order)

  const rows: MatrixRow[] = []
  const emit = (id: string, depth: number): void => {
    const kids = liveKids(id)
    rows.push({ id, depth, kids: kids.length, count: value(id) })
    if (!expanded.has(id)) return
    for (const kid of kids) emit(kid, depth + 1)
  }
  const roots = [...idx.byId.values()]
    .filter((n) => !n.parent && value(n.id) > 0)
    .map((n) => n.id)
    .sort(order)
  for (const root of roots) emit(root, 0)
  return rows
}

/** Every node that can be expanded — the "expand all" target. */
export function expandableRows(idx: VocabIndex, stats: ReadonlyMap<string, number>): Set<string> {
  const out = new Set<string>()
  for (const [id] of idx.byId) {
    if ((stats.get(id) ?? 0) <= 0) continue
    const kids = idx.children.get(id) ?? []
    if (kids.some((c) => (stats.get(c) ?? 0) > 0)) out.add(id)
  }
  return out
}

// --- the cell fold ------------------------------------------------------------------------------------

export interface MatrixCell {
  /** documents in this cell */
  docs: number
  /** max strength per role over the cell; on the roles axis this holds only the column's own role */
  roles: Record<string, number>
}

/** Which columns one document occupies in one row: on the roles axis the roles of THAT ROW's signal
 *  (file header), on the other axes the document's own columns, whatever the row. The one membership
 *  rule, shared by the aggregate and by `cellDocs`, so a cell's count and its drawer cannot disagree. */
export function columnsOf(
  axis: ColumnAxis,
  core: Pick<Core, 'orgs' | 'org_columns'>,
): (doc: DocRow, signal: RolesMap) => readonly string[] {
  if (axis === 'roles') {
    return (_doc, signal) => Object.keys(signal).filter((role) => isRole(role) && (signal[role] ?? 0) > 0)
  }
  if (axis === 'doctypes') return (doc) => [docTypeGroup(doc.ty)]
  // EVERY organisation column of the document, not just the first: a paper with a Google DeepMind
  // and an Oxford author belongs in both, so the columns overlap (see the header titles) and the
  // cells of a row do not sum to its total.
  const resolve = orgColumnResolver(core)
  return (doc) => resolve(doc)
}

/** (every catalogue node with documents × axis columns) → cells, in one pass over the corpus. The
 *  aggregate covers collapsed and expanded rows alike, so expanding a row costs no recomputation. */
export function buildAggregate(
  docs: readonly DocRow[],
  idx: VocabIndex,
  axis: ColumnAxis,
  core: Pick<Core, 'orgs' | 'org_columns'>,
): Aggregate<MatrixCell> {
  const signals = rowSignals(idx)
  const cells = new Map<string, Map<string, MatrixCell>>()
  const rowKeys: string[] = []
  const colKeys: string[] = []
  const seenCols = new Set<string>()

  if (axis === 'roles') {
    for (let d = 0; d < docs.length; d++) {
      for (const [rowKey, signal] of signals(docs[d])) {
        let row = cells.get(rowKey)
        if (!row) {
          row = new Map()
          cells.set(rowKey, row)
          rowKeys.push(rowKey)
        }
        for (const colKey in signal) {
          const strength = signal[colKey]
          if (strength <= 0 || !isRole(colKey)) continue
          if (!seenCols.has(colKey)) {
            seenCols.add(colKey)
            colKeys.push(colKey)
          }
          let cell = row.get(colKey)
          if (!cell) {
            cell = { docs: 0, roles: {} }
            row.set(colKey, cell)
          }
          cell.docs += 1
          // On this axis the cell IS one role: merging the row's other roles in would paint the
          // column's colour from a role that belongs to a different column.
          if (strength > (cell.roles[colKey] ?? 0)) cell.roles[colKey] = strength
        }
      }
    }
    return { cells, rowKeys, colKeys, get: (r, c) => cells.get(r)?.get(c) }
  }

  const resolveOrgs = axis === 'orgs' ? orgColumnResolver(core) : null
  for (let d = 0; d < docs.length; d++) {
    const doc = docs[d]
    const docSignals = signals(doc)
    if (docSignals.size === 0) continue
    if (axis === 'doctypes') {
      const colKey = docTypeGroup(doc.ty)
      if (!seenCols.has(colKey)) {
        seenCols.add(colKey)
        colKeys.push(colKey)
      }
      for (const [rowKey, signal] of docSignals) {
        let row = cells.get(rowKey)
        if (!row) {
          row = new Map()
          cells.set(rowKey, row)
          rowKeys.push(rowKey)
        }
        let cell = row.get(colKey)
        if (!cell) {
          cell = { docs: 0, roles: {} }
          row.set(colKey, cell)
        }
        cell.docs += 1
        mergeMax(cell.roles, signal)
      }
    } else {
      const cols = resolveOrgs!(doc)
      if (cols.length === 0) continue
      for (let c = 0; c < cols.length; c++) {
        const colKey = cols[c]
        if (!seenCols.has(colKey)) {
          seenCols.add(colKey)
          colKeys.push(colKey)
        }
      }
      for (const [rowKey, signal] of docSignals) {
        let row = cells.get(rowKey)
        if (!row) {
          row = new Map()
          cells.set(rowKey, row)
          rowKeys.push(rowKey)
        }
        for (let c = 0; c < cols.length; c++) {
          const colKey = cols[c]
          let cell = row.get(colKey)
          if (!cell) {
            cell = { docs: 0, roles: {} }
            row.set(colKey, cell)
          }
          cell.docs += 1
          mergeMax(cell.roles, signal)
        }
      }
    }
  }

  return { cells, rowKeys, colKeys, get: (r, c) => cells.get(r)?.get(c) }
}

/** The documents of one cell, in corpus order — what the drawer lists. Same membership rule as
 *  `buildAggregate`, so `cellDocs(...).length` is the cell's count. */
export function cellDocs(
  docs: readonly DocRow[],
  idx: VocabIndex,
  axis: ColumnAxis,
  core: Pick<Core, 'orgs' | 'org_columns'>,
  rowKey: string,
  colKey: string,
): DocRow[] {
  const signals = rowSignals(idx)
  const colsFor = columnsOf(axis, core)
  return docs.filter((doc) => {
    const signal = signals(doc).get(rowKey)
    return signal !== undefined && colsFor(doc, signal).includes(colKey)
  })
}

/** The busiest cell on screen — the log-ramp denominator. Taken over the given rows, so a matrix
 *  whose busiest visible cell holds 40 documents uses its own top end. */
export function cellMax(agg: Aggregate<MatrixCell>, rows?: readonly { id: string }[]): number {
  let max = 0
  const scan = (row: ReadonlyMap<string, MatrixCell> | undefined) => {
    if (!row) return
    for (const cell of row.values()) if (cell.docs > max) max = cell.docs
  }
  if (rows) for (const r of rows) scan(agg.cells.get(r.id))
  else for (const row of agg.cells.values()) scan(row)
  return max
}

const EMPTY_CELL_PAINT: CellPaint = { ...EMPTY_PAINT, label: 'no documents' }

/** Cell → colour, per lens. Everything paints through `palette`; nothing here invents a colour. */
export function lensFor(lens: LensKey, max: number): Lens<MatrixCell> {
  switch (lens) {
    case 'docs':
      return (cell) => (cell.docs > 0 ? paintDensity(cell.docs, max) : EMPTY_CELL_PAINT)
    case 'roles':
      return (cell) => paintRoleMix(cell.roles)
  }
}

/** 1,234 → "1.2k". Cells are ~34px wide; a full number wraps or clips. */
export function compact(n: number): string {
  if (n < 1000) return String(n)
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`
}

/** The glyph inside a cell: the document count, or the role under the role lens. On the roles axis
 *  the column already names the role, so the role lens prints the strength there instead of repeating
 *  the column's own abbreviation down the whole column. */
export function cellText(lens: LensKey, cell: MatrixCell, axis?: ColumnAxis): string {
  if (cell.docs === 0) return ''
  if (lens === 'docs') return compact(cell.docs)
  const role = rolePrecedence(cell.roles)
  if (!role) return ''
  return axis === 'roles' ? String(cell.roles[role]) : ROLE_ABBR[role]
}

/** One line of prose about a cell — the `title` attribute and the drawer's subtitle. */
export function cellSummary(cell: MatrixCell): string {
  const parts = [`${cell.docs.toLocaleString()} document${cell.docs === 1 ? '' : 's'}`]
  const role = rolePrecedence(cell.roles)
  if (role) parts.push(`top role ${role} ${cell.roles[role]}/4`)
  return parts.join(' · ')
}
