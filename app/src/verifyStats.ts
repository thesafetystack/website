// Counting for `#/verify` (the spot-check page). Pure functions over verify.json and the document
// rows — no React, no fetching — so the numbers are testable on their own and the page is layout.
//
// The rule for this whole file: EXACT counts, never a sample. verify.json holds the export's
// corpus-wide aggregates; where the same number can also be recounted from the document rows (the
// documents per flag kind, from the `fl` bits), the page shows the recount next to the exported total
// and says so when they disagree, rather than quietly trusting one of them.

import type { DocRow, FlagKind, QualityRow, Verify } from './contracts'
import { FLAG_BITS, FLAG_KINDS } from './contracts'

export interface NodeCount {
  node: string
  count: number
}

/** `{value: count}` maps (annotators, provenance) as a sorted list. */
export function rankedCounts(m: Readonly<Record<string, number>>): NodeCount[] {
  return Object.entries(m)
    .map(([node, count]) => ({ node, count }))
    .sort((a, b) => b.count - a.count || a.node.localeCompare(b.node))
}

/** Documents carrying each flag kind, recounted from the rows' `fl` bits. */
export function flagKindDocs(docs: readonly DocRow[]): Record<FlagKind, number> {
  const out = Object.fromEntries(FLAG_KINDS.map((k) => [k, 0])) as Record<FlagKind, number>
  for (const d of docs) {
    if (d.fl === 0) continue
    for (const k of FLAG_KINDS) if (d.fl & FLAG_BITS[k]) out[k] += 1
  }
  return out
}

/** Documents with any flag, recounted from the rows. */
export function docsWithFlags(docs: readonly DocRow[]): number {
  let n = 0
  for (const d of docs) if (d.fl !== 0) n += 1
  return n
}

export interface Disagreement {
  what: string
  exported: number
  recounted: number
}

/** Exported totals that the rows can recount, compared. Empty is the expected result: a difference
 *  means verify.json and the document rows come from different exports, or one of the two counts is
 *  wrong — exactly the thing a spot-check page must not hide. */
export function crossCheck(verify: Verify, docs: readonly DocRow[]): Disagreement[] {
  const out: Disagreement[] = []
  const check = (what: string, exported: number, recounted: number) => {
    if (exported !== recounted) out.push({ what, exported, recounted })
  }
  check('documents', verify.totals.docs, docs.length)
  check('documents with flags', verify.totals.docs_with_flags, docsWithFlags(docs))
  return out
}

/** The quality table row the page highlights: the model-roles judgement. */
export function isModelsQualityRow(row: QualityRow): boolean {
  return row.judgement.startsWith('Models:')
}

/** Share as a percentage string with one decimal, or a dash without a denominator. */
export function pct(n: number, d: number): string {
  return d > 0 ? `${((100 * n) / d).toFixed(1)}%` : '—'
}
