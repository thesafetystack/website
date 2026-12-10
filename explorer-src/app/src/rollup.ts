// Aggregation over the in-memory rows (`DocRow`, decoded from docs/<k>.json by api.ts): the one place
// the matrix and the entity pages agree on what a document "says" about a catalogue node or an
// organisation. Everything here is pure and synchronous: the rows are already in memory, so the whole
// matrix is a couple of passes over the corpus.
//
// Counting rule (every aggregate: the matrix, the model, organisation and person pages, the technique
// view): a document counts for a node when its annotation gives that node a role at strength 1 or
// more (`r`, the models[] rows with mentioned >= 1). Named derivatives (`v`, variant_models) are not
// counted; they are listed on the document page, and only the explicit "include variant models"
// opt-ins of the Documents filter and the sampler fold them in (`includeVariants`). All-zero
// candidate rows are not in the rows at all.

import type { Core, DocRow, OrgBasis, OrgColumn } from './contracts'
import type { Role, RolesMap } from './palette'
import { expandCodes, isRole } from './palette'
import type { VocabIndex } from './vocab'
import { subtree } from './vocab'

/** The sentence every caption uses for named derivatives, so the views cannot drift apart (the
 *  export's technique column rule carries the same sentence). */
export const VARIANTS_NOT_COUNTED =
  'Named derivatives of a model (fine-tunes, size variants) are listed on the document page and not counted.'

/** The counting rule, in the words the matrix caption and the model page share. */
export const COUNTING_RULE =
  'A document counts for a model when its annotation gives that model, or a model below it in the catalogue, a role at strength 1 or more. ' +
  VARIANTS_NOT_COUNTED +
  ' Candidates the annotation rejected, with every role 0, are never counted.'

export interface FoldOpts {
  /** Fold the `v` (variant_models) map in alongside `r`. Off by default and off in every aggregate:
   *  a variant row is evidence about a DERIVATIVE of the node ("Llama2-7B-chat" → llama-2-7b), and
   *  counting it would credit the derivative's role to the base model. Only the explicit opt-ins
   *  (Documents filter, sampler) turn it on. */
  includeVariants?: boolean
}

/** Merge `b` into `a` in place, keeping the LARGER strength per role. Two pieces of evidence for
 *  the same interaction are not two interactions, so max — not sum. Exported because every fold
 *  that combines role maps has to agree on this: a subtree rollup that summed, or that let a
 *  later weaker row overwrite a stronger one, would report a different corpus. */
export function mergeMax(a: Record<string, number>, b: RolesMap): void {
  for (const role in b) {
    const strength = b[role]
    if (strength > (a[role] ?? 0)) a[role] = strength
  }
}

/** Every organisation of one document: the own-publication channels' (`oc`) first, then the byline
 *  affiliations' (`oa`) in release order, deduplicated.
 *
 *  The ONE place this union is decided: the matrix organisation axis, the documents filter, the
 *  organisation page's membership test, the row list and the sampler all ask the question, and a
 *  surface that read `oc` or `oa` alone would silently show one basis only. */
export function docOrgs(row: DocRow): string[] {
  const oc = row.oc
  const oa = row.oa
  if (oc.length === 0 && oa.length === 0) return []
  const out: string[] = []
  for (let i = 0; i < oc.length; i++) {
    const org = oc[i]
    if (!out.includes(org)) out.push(org)
  }
  for (let i = 0; i < oa.length; i++) {
    const org = oa[i]
    if (!out.includes(org)) out.push(org)
  }
  return out
}

/** Each organisation of one document with the basis it rests on, one entry per (organisation,
 *  basis): the `channel` ones first, then `affiliation` in release order. An organisation that is
 *  both a channel's and an affiliation's appears twice. Same order and entries as the detail's
 *  `meta.orgs`. */
export function docOrgsWithBasis(row: DocRow): { org: string; basis: OrgBasis }[] {
  const out: { org: string; basis: OrgBasis }[] = []
  for (const [basis, list] of [
    ['channel', row.oc],
    ['affiliation', row.oa],
  ] as const) {
    const seen = new Set<string>()
    for (const org of list) {
      if (seen.has(org)) continue
      seen.add(org)
      out.push({ org, basis })
    }
  }
  return out
}

/** Organisation id → itself and every ancestor (`parent` chain in `core.orgs`), memoised per call of
 *  this factory. A document belongs to an organisation's page when one of its organisations is that
 *  organisation or lies below it. */
export function orgClosure(core: Pick<Core, 'orgs'>): (org: string) => readonly string[] {
  const memo = new Map<string, string[]>()
  return (org) => {
    let chain = memo.get(org)
    if (!chain) {
      chain = []
      const seen = new Set<string>()
      let cur: string | null = org
      while (cur !== null && !seen.has(cur)) {
        seen.add(cur)
        chain.push(cur)
        cur = core.orgs[cur]?.parent ?? null
      }
      memo.set(org, chain)
    }
    return chain
  }
}

/** Does one document belong to `org` (the organisation itself or one of its units), on any basis? */
export function docInOrg(row: DocRow, org: string, closure: (org: string) => readonly string[]): boolean {
  for (const o of docOrgs(row)) if (closure(o).includes(org)) return true
  return false
}

/** On which bases one document belongs to `org` (itself or a unit): `channel` when one of the
 *  own-publication channels' organisations falls under it, `affiliation` when a byline affiliation
 *  does. Both can hold. */
export function orgBases(
  row: DocRow,
  org: string,
  closure: (org: string) => readonly string[],
): { channel: boolean; affiliation: boolean } {
  return {
    channel: row.oc.some((o) => closure(o).includes(org)),
    affiliation: row.oa.some((o) => closure(o).includes(org)),
  }
}

/** The matrix organisation columns (`core.org_columns`) one document falls in, in column order.
 *
 *  An organisation belongs to the first `frontier-lab` or `ai-safety-org` column whose `org` is the
 *  organisation itself or one of its ancestors (`parent` chain in `core.orgs`); an organisation under
 *  none of them goes to the `aggregate` column whose `types` hold the type of its top-level
 *  organisation. A document with no organisation is in the `none` column. Same rule as export.py
 *  `org_columns`, whose per-column `docs` counts this re-derives. Memoised per organisation. */
export function orgColumnResolver(core: Pick<Core, 'orgs' | 'org_columns'>): (row: DocRow) => string[] {
  const roots = new Map<string, string>()
  const aggregates: OrgColumn[] = []
  let none: string | null = null
  for (const col of core.org_columns) {
    if (col.kind === 'frontier-lab' || col.kind === 'ai-safety-org') {
      if (col.org) roots.set(col.org, col.key)
    } else if (col.kind === 'aggregate') aggregates.push(col)
    else none = col.key
  }
  const order = new Map(core.org_columns.map((c, i) => [c.key, i]))
  const memo = new Map<string, string | null>()

  const columnOf = (org: string): string | null => {
    const hit = memo.get(org)
    if (hit !== undefined) return hit
    let cur: string | null = org
    let top = org
    const seen = new Set<string>()
    let key: string | null = null
    while (cur !== null && !seen.has(cur)) {
      seen.add(cur)
      const root = roots.get(cur)
      if (root !== undefined) {
        key = root
        break
      }
      top = cur
      cur = core.orgs[cur]?.parent ?? null
    }
    if (key === null) {
      const type = core.orgs[top]?.type
      key = aggregates.find((c) => type !== undefined && (c.types ?? []).includes(type))?.key ?? null
    }
    memo.set(org, key)
    return key
  }

  const noneResult = none !== null ? [none] : []
  const singleMemo = new Map<string, string[]>()
  const single = (key: string): string[] => {
    let arr = singleMemo.get(key)
    if (!arr) {
      arr = [key]
      singleMemo.set(key, arr)
    }
    return arr
  }

  return (row) => {
    const oc = row.oc
    const oa = row.oa
    const total = oc.length + oa.length
    if (total === 0) return noneResult
    if (total === 1) {
      const key = columnOf(oc.length === 1 ? oc[0] : oa[0])
      return key !== null ? single(key) : []
    }
    const keys = new Set<string>()
    for (let i = 0; i < oc.length; i++) {
      const key = columnOf(oc[i])
      if (key !== null) keys.add(key)
    }
    for (let i = 0; i < oa.length; i++) {
      const key = columnOf(oa[i])
      if (key !== null) keys.add(key)
    }
    if (keys.size === 0) return []
    if (keys.size === 1) return single(keys.values().next().value as string)
    return [...keys].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
  }
}

// Per-row memo of `docNodeRoles`, one per fold mode. The matrix, the model page and the summaries
// ask the same question of the same 43,826 rows many times over (once per row key, once per cell);
// expanding the role codes once per row is what keeps an axis switch well under a second. Keyed
// weakly on the row object, so a reloaded corpus drops the old entries with the old rows.
const nodeRolesMemo = new WeakMap<DocRow, ReadonlyMap<string, RolesMap>>()
const nodeRolesWithVariantsMemo = new WeakMap<DocRow, ReadonlyMap<string, RolesMap>>()

/** Every catalogue node this document gives a role (mentioned >= 1), with the roles expanded to full
 *  names. With `includeVariants`, `v` is folded in by max per role (the opt-in filters only; no
 *  aggregate counts variant rows).
 *
 *  Memoised per row: the result is shared, so callers must treat it (and its role maps) as
 *  read-only — merge INTO a map of your own, never into one of these. */
export function docNodeRoles(row: DocRow, opts: FoldOpts = {}): ReadonlyMap<string, RolesMap> {
  const memo = opts.includeVariants ? nodeRolesWithVariantsMemo : nodeRolesMemo
  const hit = memo.get(row)
  if (hit) return hit
  const out = computeNodeRoles(row, opts)
  memo.set(row, out)
  return out
}

const EMPTY_NODE_ROLES: ReadonlyMap<string, RolesMap> = new Map()

function computeNodeRoles(row: DocRow, opts: FoldOpts): ReadonlyMap<string, RolesMap> {
  const hasV = Boolean(opts.includeVariants && row.v)
  let out: Map<string, RolesMap> | null = null
  for (const node in row.r) {
    if (!out) out = new Map()
    out.set(node, expandCodes(row.r[node]))
  }
  if (!hasV) return out ?? EMPTY_NODE_ROLES
  const v = row.v!
  let cloned: Set<string> | null = null
  for (const node in v) {
    if (!out) out = new Map()
    const expanded = expandCodes(v[node])
    const existing = out.get(node)
    if (existing) {
      if (cloned?.has(node)) {
        mergeMax(existing as Record<string, number>, expanded)
      } else {
        const copy: Record<string, number> = { ...existing }
        mergeMax(copy, expanded)
        out.set(node, copy)
        if (!cloned) cloned = new Set()
        cloned.add(node)
      }
    } else {
      out.set(node, expanded)
    }
  }
  return out ?? EMPTY_NODE_ROLES
}

export interface TouchOpts extends FoldOpts {
  /** require some role on the node at >= this strength */
  minStrength?: number
  /** require this specific role (at `minStrength` if that is given too) */
  role?: Role
}

/** Does one doc satisfy the predicate on at least ONE node of `nodes`?
 *
 *  All the given predicates must hold on the SAME node: "built_on >= 3 somewhere in the GPT-4 family"
 *  must not be satisfied by `built_on` on one member and strength 3 on another. */
function touches(doc: DocRow, nodes: ReadonlySet<string>, opts: TouchOpts): boolean {
  const wantRole = opts.role
  const minStrength = opts.minStrength ?? 0
  const roles = docNodeRoles(doc, opts)

  for (const [node, nodeRoles] of roles) {
    if (!nodes.has(node)) continue
    if (wantRole === undefined && minStrength === 0) return true
    if (wantRole !== undefined) {
      if ((nodeRoles[wantRole] ?? 0) >= Math.max(1, minStrength)) return true
      continue
    }
    for (const role in nodeRoles) {
      if (isRole(role) && nodeRoles[role] >= minStrength) return true
    }
  }
  return false
}

/** Docs with signal on `root` or anything under it (pages are node-generic with
 *  subtree rollup). Order is preserved from `docs`, which is doc_id order from the export. */
export function docsTouchingSubtree(
  docs: readonly DocRow[],
  idx: VocabIndex,
  root: string,
  opts: TouchOpts = {},
): DocRow[] {
  const nodes = subtree(idx, root)
  return docs.filter((d) => touches(d, nodes, opts))
}

/** Same predicate against an explicit node set — for callers that already hold one (the matrix
 *  computes each row's subtree once and reuses it across every column). */
export function docsTouchingNodes(
  docs: readonly DocRow[],
  nodes: ReadonlySet<string>,
  opts: TouchOpts = {},
): DocRow[] {
  return docs.filter((d) => touches(d, nodes, opts))
}

// --- generic cell aggregation ---------------------------------------------------------------------

/** How one cell accumulates. `add` sees the doc AND the cell's coordinates, which is what lets a
 *  role-mix lens read the strength of exactly the (node, role) pair the cell stands for. */
export interface CellReducer<Cell> {
  init: () => Cell
  add: (cell: Cell, doc: DocRow, rowKey: string, colKey: string) => Cell
}

export interface Aggregate<Cell> {
  /** rowKey → colKey → cell; only non-empty cells exist */
  cells: ReadonlyMap<string, ReadonlyMap<string, Cell>>
  /** row and column keys in first-seen order — the caller decides how to sort and which to show */
  rowKeys: readonly string[]
  colKeys: readonly string[]
  get(rowKey: string, colKey: string): Cell | undefined
}

/** A doc's keys on one axis. Returning several is normal and is the point: a doc touches many
 *  vocabulary nodes (rows) and carries many roles (columns), and contributes to the cross product
 *  of the two. Return `[]` to drop the doc from that axis entirely. */
export type KeyFn = (doc: DocRow) => readonly string[]

/** (rows × cols) → cell, over a doc list. The matrix uses this with three different column axes
 *  (roles / channel groups / orgs) and several reducers; nothing here knows about any of them. */
export function aggregateCells<Cell>(
  docs: readonly DocRow[],
  rowKeyFn: KeyFn,
  colKeyFn: KeyFn,
  reducer: CellReducer<Cell>,
): Aggregate<Cell> {
  const cells = new Map<string, Map<string, Cell>>()
  const rowKeys: string[] = []
  const colKeys: string[] = []
  const seenCols = new Set<string>()

  for (const doc of docs) {
    const rows = rowKeyFn(doc)
    if (rows.length === 0) continue
    const cols = colKeyFn(doc)
    if (cols.length === 0) continue
    for (const rowKey of rows) {
      let row = cells.get(rowKey)
      if (!row) {
        row = new Map<string, Cell>()
        cells.set(rowKey, row)
        rowKeys.push(rowKey)
      }
      for (const colKey of cols) {
        if (!seenCols.has(colKey)) {
          seenCols.add(colKey)
          colKeys.push(colKey)
        }
        const current = row.get(colKey) ?? reducer.init()
        row.set(colKey, reducer.add(current, doc, rowKey, colKey))
      }
    }
  }

  return {
    cells,
    rowKeys,
    colKeys,
    get: (rowKey, colKey) => cells.get(rowKey)?.get(colKey),
  }
}

// --- ready-made reducers ---------------------------------------------------------------------------
// The two the matrix lenses need. Kept here rather than in the matrix page so a model or org
// page can show the same numbers without copying the fold.

export interface CountCell {
  docs: number
  flagged: number
  docIds: string[]
}

/** Doc counts per cell, with the ids so a cell click can open the drawer without a second pass. */
export const countReducer: CellReducer<CountCell> = {
  init: () => ({ docs: 0, flagged: 0, docIds: [] }),
  add: (cell, doc) => {
    cell.docs += 1
    if (doc.fl) cell.flagged += 1
    cell.docIds.push(doc.id)
    return cell
  },
}

/** Max strength per role across the cell's docs — the input to `paintRoleMix`. */
export function roleMaxReducer(opts: FoldOpts = {}): CellReducer<Record<string, number>> {
  return {
    init: () => ({}),
    add: (cell, doc, rowKey) => {
      const roles = docNodeRoles(doc, opts).get(rowKey)
      if (roles) mergeMax(cell, roles)
      return cell
    },
  }
}

/** Largest `docs` count in an aggregate — the denominator `logIntensity` needs. */
export function maxDocCount(agg: Aggregate<CountCell>): number {
  let max = 0
  for (const row of agg.cells.values()) {
    for (const cell of row.values()) if (cell.docs > max) max = cell.docs
  }
  return max
}
