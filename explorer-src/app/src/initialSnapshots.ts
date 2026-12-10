// Precomputed full-corpus matrix snapshots (`matrix-initial.json` and `tech-initial.json`) written at
// build time from the exact same aggregation code the views run. On a cold visit, the Models and
// Techniques tables render immediately from ~145 KB / ~53 KB (gzipped) of precomputed cells while the 11 MB
// document chunks download in the background for cell drawers and year-range filtering.
//
// Both files are strictly verified against core.json's release tag and document count; any mismatch or
// missing file returns `null` so the app transparently falls back to client-side folding.

import type { Core, DocRow } from './contracts'
import type { ColumnAxis, MatrixCell } from './matrix'
import { DOC_TYPE_GROUPS, buildAggregate, nodeStats } from './matrix'
import { ROLES } from './palette'
import type { Aggregate } from './rollup'
import type { DocTechRows, Techniques } from './techContracts'
import type { ColumnSet, Rule, TechFold } from './techniques'
import { buildTechTree, techFold } from './techniques'
import type { VocabIndex } from './vocab'
import type { YearBounds } from './yearFilter'
import { yearBounds } from './yearFilter'

const DOCTYPE_KEYS: readonly string[] = DOC_TYPE_GROUPS.map((g) => g.key)

function packFullRoles(roles: Readonly<Record<string, number>>): number {
  let packed = 0
  for (let i = 0; i < ROLES.length; i++) {
    const s = roles[ROLES[i]] ?? 0
    if (s > 0) packed += s * 10 ** i
  }
  return packed
}

function unpackFullRoles(packed: number): Record<string, number> {
  const out: Record<string, number> = {}
  let x = packed
  for (let i = 0; x > 0 && i < ROLES.length; i++) {
    const s = x % 10
    if (s > 0) out[ROLES[i]] = s
    x = Math.floor(x / 10)
  }
  return out
}

// --- Models initial snapshot -----------------------------------------------------------------------

export interface MatrixInitialWire {
  format: 'matrix-initial-1'
  release: string
  docs: number
  bounds: YearBounds | null
  nodes: string[]
  stats: number[]
  /** flat quads [nodeIdx, roleIdx, docsCount, maxStrength] */
  roles: number[]
  /** flat quads [nodeIdx, dtIdx, docsCount, packedRoles] */
  doctypes: number[]
  orgCols: string[]
  /** flat quads [nodeIdx, orgColIdx, docsCount, packedRoles] */
  orgs: number[]
}

export interface MatrixInitial {
  bounds: YearBounds | null
  stats: Map<string, number>
  agg: Record<ColumnAxis, Aggregate<MatrixCell>>
}

export function encodeMatrixInitial(core: Core, docs: readonly DocRow[], vocab: VocabIndex): MatrixInitialWire {
  const statsMap = nodeStats(docs, vocab)
  const nodes = [...statsMap.keys()]
  const nodeIndex = new Map(nodes.map((id, i) => [id, i]))
  const stats = nodes.map((id) => statsMap.get(id) ?? 0)

  const roleIndex = new Map<string, number>(ROLES.map((r, i) => [r, i]))
  const dtIndex = new Map<string, number>(DOCTYPE_KEYS.map((k, i) => [k, i]))
  const orgCols = core.org_columns.map((c) => c.key)
  const orgIndex = new Map<string, number>(orgCols.map((k, i) => [k, i]))

  const encodeAxis = (axis: ColumnAxis, colIdx: Map<string, number>, singleRole: boolean): number[] => {
    const agg = buildAggregate(docs, vocab, axis, core)
    const out: number[] = []
    for (const [rowKey, row] of agg.cells) {
      const rIdx = nodeIndex.get(rowKey)
      if (rIdx === undefined) continue
      for (const [colKey, cell] of row) {
        const cIdx = colIdx.get(colKey)
        if (cIdx === undefined || cell.docs <= 0) continue
        out.push(rIdx, cIdx, cell.docs, singleRole ? (cell.roles[colKey] ?? 0) : packFullRoles(cell.roles))
      }
    }
    return out
  }

  return {
    format: 'matrix-initial-1',
    release: core.release.tag,
    docs: core.counts.docs,
    bounds: yearBounds(docs),
    nodes,
    stats,
    roles: encodeAxis('roles', roleIndex, true),
    doctypes: encodeAxis('doctypes', dtIndex, false),
    orgCols,
    orgs: encodeAxis('orgs', orgIndex, false),
  }
}

function isBounds(v: unknown): v is YearBounds | null {
  if (v === null) return true
  if (typeof v !== 'object' || Array.isArray(v)) return false
  const b = v as Record<string, unknown>
  return (
    typeof b.min === 'number' &&
    Number.isSafeInteger(b.min) &&
    typeof b.max === 'number' &&
    Number.isSafeInteger(b.max) &&
    typeof b.undated === 'number' &&
    Number.isSafeInteger(b.undated) &&
    b.undated >= 0
  )
}

function decodeAxis(
  quads: unknown,
  nodes: readonly string[],
  cols: readonly string[],
  singleRole: boolean,
): Aggregate<MatrixCell> | null {
  if (!Array.isArray(quads) || quads.length % 4 !== 0) return null
  const cells = new Map<string, Map<string, MatrixCell>>()
  const rowKeys: string[] = []
  const colKeys: string[] = []
  const seenCols = new Set<string>()
  const nNodes = nodes.length
  const nCols = cols.length

  for (let i = 0; i < quads.length; i += 4) {
    const rIdx = quads[i]
    const cIdx = quads[i + 1]
    const count = quads[i + 2]
    const roleVal = quads[i + 3]
    if (
      typeof rIdx !== 'number' ||
      typeof cIdx !== 'number' ||
      typeof count !== 'number' ||
      typeof roleVal !== 'number' ||
      rIdx < 0 ||
      rIdx >= nNodes ||
      cIdx < 0 ||
      cIdx >= nCols ||
      count <= 0
    ) {
      return null
    }
    const rowKey = nodes[rIdx]
    const colKey = cols[cIdx]
    let row = cells.get(rowKey)
    if (!row) {
      row = new Map()
      cells.set(rowKey, row)
      rowKeys.push(rowKey)
    }
    if (!seenCols.has(colKey)) {
      seenCols.add(colKey)
      colKeys.push(colKey)
    }
    row.set(colKey, {
      docs: count,
      roles: singleRole ? (roleVal > 0 ? { [colKey]: roleVal } : {}) : unpackFullRoles(roleVal),
    })
  }
  return { cells, rowKeys, colKeys, get: (r, c) => cells.get(r)?.get(c) }
}

export function decodeMatrixInitial(raw: unknown, core: Core): MatrixInitial | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const w = raw as Record<string, unknown>
  if (w.format !== 'matrix-initial-1' || w.release !== core.release.tag || w.docs !== core.counts.docs) {
    return null
  }
  if (!isBounds(w.bounds) || !Array.isArray(w.nodes) || !Array.isArray(w.stats) || !Array.isArray(w.orgCols)) {
    return null
  }
  if (w.nodes.length !== w.stats.length) return null
  const nodes = w.nodes as string[]
  const stats = new Map<string, number>()
  for (let i = 0; i < nodes.length; i++) {
    const id = nodes[i]
    const n = w.stats[i]
    if (typeof id !== 'string' || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return null
    stats.set(id, n)
  }
  const orgCols = w.orgCols as string[]
  for (let i = 0; i < orgCols.length; i++) if (typeof orgCols[i] !== 'string') return null

  const roles = decodeAxis(w.roles, nodes, ROLES, true)
  const doctypes = decodeAxis(w.doctypes, nodes, DOCTYPE_KEYS, false)
  const orgs = decodeAxis(w.orgs, nodes, orgCols, false)
  if (!roles || !doctypes || !orgs) return null

  return {
    bounds: w.bounds,
    stats,
    agg: { roles, doctypes, orgs },
  }
}

// --- Techniques initial snapshot -------------------------------------------------------------------

export type TechFoldKey = `${ColumnSet}|${Rule}`

const TECH_FOLD_SPECS: readonly [ColumnSet, Rule, TechFoldKey][] = [
  ['families', 'any', 'families|any'],
  ['families', 'used', 'families|used'],
  ['makers', 'any', 'makers|any'],
  ['makers', 'used', 'makers|used'],
]

export interface TechFoldWire {
  cols: number
  docsWithTechnique: number
  rowTotals: number[]
  colTotals: number[]
  /** sparse non-zero cells as flat triples [rowIdx, colIdx, count] */
  cells: number[]
}

export interface TechInitialWire {
  format: 'tech-initial-1'
  release: string
  docs: number
  bounds: YearBounds | null
  keys: string[]
  folds: Record<TechFoldKey, TechFoldWire>
}

export interface TechInitial {
  bounds: YearBounds | null
  folds: Record<TechFoldKey, TechFold>
}

export function encodeTechInitial(
  core: Core,
  docs: readonly DocRow[],
  techRows: readonly DocTechRows[],
  techniques: Techniques,
  vocab: VocabIndex,
): TechInitialWire {
  const tree = buildTechTree(techniques)
  const nrows = tree.keys.length
  const folds = {} as Record<TechFoldKey, TechFoldWire>

  for (const [set, rule, key] of TECH_FOLD_SPECS) {
    const fold = techFold(core, vocab, docs, techRows, techniques, set, rule)
    const cells: number[] = []
    for (let r = 0; r < nrows; r++) {
      const base = r * fold.cols
      for (let c = 0; c < fold.cols; c++) {
        const v = fold.cells[base + c]
        if (v > 0) cells.push(r, c, v)
      }
    }
    folds[key] = {
      cols: fold.cols,
      docsWithTechnique: fold.docsWithTechnique,
      rowTotals: Array.from(fold.rowTotals),
      colTotals: Array.from(fold.colTotals),
      cells,
    }
  }

  return {
    format: 'tech-initial-1',
    release: core.release.tag,
    docs: core.counts.docs,
    bounds: yearBounds(docs),
    keys: tree.keys,
    folds,
  }
}

export function decodeTechInitial(raw: unknown, core: Core, techniques: Techniques): TechInitial | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const w = raw as Record<string, unknown>
  if (w.format !== 'tech-initial-1' || w.release !== core.release.tag || w.docs !== core.counts.docs) {
    return null
  }
  if (!isBounds(w.bounds) || !Array.isArray(w.keys) || typeof w.folds !== 'object' || w.folds === null) {
    return null
  }
  const tree = buildTechTree(techniques)
  if (w.keys.length !== tree.keys.length) return null
  for (let i = 0; i < tree.keys.length; i++) if (w.keys[i] !== tree.keys[i]) return null

  const nrows = tree.keys.length
  const rawFolds = w.folds as Record<string, unknown>
  const folds = {} as Record<TechFoldKey, TechFold>

  for (const [set, rule, key] of TECH_FOLD_SPECS) {
    const fw = rawFolds[key]
    if (typeof fw !== 'object' || fw === null || Array.isArray(fw)) return null
    const f = fw as Record<string, unknown>
    const ncols = f.cols
    const docsWithTechnique = f.docsWithTechnique
    if (
      typeof ncols !== 'number' ||
      !Number.isSafeInteger(ncols) ||
      ncols !== techniques.model_columns[set].length ||
      typeof docsWithTechnique !== 'number' ||
      !Number.isSafeInteger(docsWithTechnique) ||
      !Array.isArray(f.rowTotals) ||
      f.rowTotals.length !== nrows ||
      !Array.isArray(f.colTotals) ||
      f.colTotals.length !== ncols ||
      !Array.isArray(f.cells) ||
      f.cells.length % 3 !== 0
    ) {
      return null
    }
    const rowTotals = new Int32Array(nrows)
    for (let i = 0; i < nrows; i++) rowTotals[i] = f.rowTotals[i] as number
    const colTotals = new Int32Array(ncols)
    for (let i = 0; i < ncols; i++) colTotals[i] = f.colTotals[i] as number
    const cells = new Int32Array(nrows * ncols)
    for (let i = 0; i < f.cells.length; i += 3) {
      const r = f.cells[i] as number
      const c = f.cells[i + 1] as number
      const v = f.cells[i + 2] as number
      if (r < 0 || r >= nrows || c < 0 || c >= ncols || v < 0) return null
      cells[r * ncols + c] = v
    }
    folds[key] = {
      rule,
      set,
      cols: ncols,
      cells,
      rowTotals,
      colTotals,
      docsWithTechnique,
      get: (rk, col) => {
        const r = tree.index.get(rk)
        return r === undefined ? 0 : cells[r * ncols + col]
      },
      rowTotal: (rk) => {
        const r = tree.index.get(rk)
        return r === undefined ? 0 : rowTotals[r]
      },
    }
  }

  return { bounds: w.bounds, folds }
}
