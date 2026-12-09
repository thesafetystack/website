// Publication-year interval filter shared across Models, Techniques and Documents.
// Pure functions over DocRow so the same predicate governs matrix cells, drawers and the document list.

import type { DocRow } from './contracts'

export interface YearBounds {
  min: number
  max: number
  undated: number
}

export interface YearRange {
  from: number
  to: number
  includeUndated: boolean
}

const YEAR_RE = /^(\d{4})(?:-|$)/

/** Four-digit publication year of a document row, or null when undated / unparseable. */
export function docYear(d: Pick<DocRow, 'd'>): number | null {
  if (!d.d) return null
  const m = YEAR_RE.exec(d.d)
  return m ? Number(m[1]) : null
}

/** Min/max publication year and count of undated documents in the corpus. Null when no doc has a year. */
export function yearBounds(docs: readonly Pick<DocRow, 'd'>[]): YearBounds | null {
  let min = Infinity
  let max = -Infinity
  let undated = 0
  for (const d of docs) {
    const y = docYear(d)
    if (y === null) {
      undated += 1
    } else {
      if (y < min) min = y
      if (y > max) max = y
    }
  }
  if (!Number.isFinite(min)) return null
  return { min, max, undated }
}

export function fullYearRange(bounds: YearBounds): YearRange {
  return { from: bounds.min, to: bounds.max, includeUndated: true }
}

/** Clamp a possibly stale/arbitrary range to the active corpus bounds. */
export function clampYearRange(range: YearRange | null, bounds: YearBounds): YearRange {
  if (!range) return fullYearRange(bounds)
  const from = Math.max(bounds.min, Math.min(bounds.max, Math.min(range.from, range.to)))
  const to = Math.max(bounds.min, Math.min(bounds.max, Math.max(range.from, range.to)))
  return { from, to, includeUndated: range.includeUndated }
}

/** True when the range narrows the corpus at all (year bounds or excluding undated docs). */
export function isYearFiltered(range: YearRange, bounds: YearBounds): boolean {
  if (range.from > bounds.min || range.to < bounds.max) return true
  return !range.includeUndated && bounds.undated > 0
}

export function matchesYearRange(d: Pick<DocRow, 'd'>, range: YearRange): boolean {
  const y = docYear(d)
  if (y === null) return range.includeUndated
  return y >= range.from && y <= range.to
}

/** Filter document rows by year interval; returns the original array reference when unfiltered. */
export function filterByYear<T extends Pick<DocRow, 'd'>>(
  docs: readonly T[],
  range: YearRange | null,
  bounds: YearBounds | null,
): readonly T[] {
  if (!bounds || !range) return docs
  const r = clampYearRange(range, bounds)
  if (!isYearFiltered(r, bounds)) return docs
  return docs.filter((d) => matchesYearRange(d, r))
}

/** Filter `docs` and a 1-to-1 aligned array (e.g. `techRows`) in lockstep so indices stay matched. */
export function filterAlignedByYear<D extends Pick<DocRow, 'd'>, A>(
  docs: readonly D[],
  aligned: readonly A[],
  range: YearRange | null,
  bounds: YearBounds | null,
): { docs: readonly D[]; aligned: readonly A[] } {
  if (!bounds || !range) return { docs, aligned }
  const r = clampYearRange(range, bounds)
  if (!isYearFiltered(r, bounds)) return { docs, aligned }
  const outDocs: D[] = []
  const outAligned: A[] = []
  const n = Math.min(docs.length, aligned.length)
  for (let i = 0; i < n; i++) {
    if (matchesYearRange(docs[i], r)) {
      outDocs.push(docs[i])
      outAligned.push(aligned[i])
    }
  }
  return { docs: outDocs, aligned: outAligned }
}

export function formatYearRange(range: YearRange): string {
  return range.from === range.to ? String(range.from) : `${range.from}–${range.to}`
}

/** Map a pointer X position along a slider track (accounting for thumb radius) to a clamped year. */
export function yearFromPointerX(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  bounds: YearBounds,
  thumbRadius = 7,
): number {
  const usable = Math.max(1, rectWidth - thumbRadius * 2)
  const t = Math.max(0, Math.min(1, (clientX - rectLeft - thumbRadius) / usable))
  return Math.round(bounds.min + t * (bounds.max - bounds.min))
}

/** Decide whether a pointerdown on stacked or overlapping thumbs should pivot (when `from === to`),
 *  or capture a specific thumb ('from' or 'to') when thumbs sit closer than ~18px (e.g. adjacent
 *  years like 2025–2026 where the top `to` thumb covers the `from` thumb's center). Returns null
 *  when thumbs are separated enough for native range inputs to handle directly. */
export function pickOverlapDrag(
  active: YearRange,
  bounds: YearBounds,
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  thumbRadius = 7,
  overlapPx = 18,
): { mode: 'pivot'; year: number } | { mode: 'thumb'; thumb: 'from' | 'to' } | null {
  if (active.from === active.to) return { mode: 'pivot', year: active.from }
  const span = bounds.max - bounds.min
  if (span <= 0) return null
  const usable = Math.max(1, rectWidth - thumbRadius * 2)
  const fromX = rectLeft + thumbRadius + ((active.from - bounds.min) / span) * usable
  const toX = rectLeft + thumbRadius + ((active.to - bounds.min) / span) * usable
  if (toX - fromX >= overlapPx) return null
  const midX = (fromX + toX) / 2
  return { mode: 'thumb', thumb: clientX <= midX ? 'from' : 'to' }
}

/** Next YearRange after moving either thumb, or pivoting from a collapsed single-year drag.
 *  When `pivotYear` is set (pointer drag started while `from === to`), moving left of the pivot
 *  widens `from` and moving right widens `to`, so stacked thumbs never trap mouse users. */
export function updateYearThumb(
  active: YearRange,
  bounds: YearBounds,
  thumb: 'from' | 'to',
  rawValue: number,
  pivotYear: number | null = null,
): YearRange {
  const v = Math.max(bounds.min, Math.min(bounds.max, Math.round(rawValue)))
  const wasFull = !isYearFiltered(active, bounds)
  let from: number
  let to: number
  if (pivotYear !== null) {
    from = Math.min(v, pivotYear)
    to = Math.max(v, pivotYear)
  } else if (thumb === 'from') {
    from = Math.min(v, active.to)
    to = active.to
  } else {
    from = active.from
    to = Math.max(v, active.from)
  }
  const isFullSpan = from === bounds.min && to === bounds.max
  return {
    from,
    to,
    includeUndated: isFullSpan ? true : wasFull ? false : active.includeUndated,
  }
}
