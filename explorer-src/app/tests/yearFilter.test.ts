// Unit and render tests for the publication-year interval filter (yearFilter.ts + YearFilterControl.tsx).

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DocsPage } from '../src/DocsPage'
import { MatrixPage } from '../src/MatrixPage'
import { TechniquesView } from '../src/TechniquesPage'
import {
  clampYearRange,
  docYear,
  filterAlignedByYear,
  filterByYear,
  formatYearRange,
  fullYearRange,
  isYearFiltered,
  matchesYearRange,
  pickOverlapDrag,
  updateYearThumb,
  yearBounds,
  yearFromPointerX,
} from '../src/yearFilter'
import { core, docs, synthRow } from './fixture'
import { techRows, techniques } from './techFixture'

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)

describe('yearFilter pure helpers', () => {
  it('extracts publication years from full dates, year-only dates and nulls', () => {
    expect(docYear({ d: '2026-11-04' })).toBe(2026)
    expect(docYear({ d: '2025' })).toBe(2025)
    expect(docYear({ d: null })).toBeNull()
    expect(docYear({ d: '' })).toBeNull()
    expect(docYear({ d: 'bad' })).toBeNull()
  })

  it('computes corpus bounds and undated counts from the fixture', () => {
    const b = yearBounds(docs)
    expect(b).not.toBeNull()
    expect(b!.min).toBeLessThanOrEqual(b!.max)
    expect(b!.undated).toBe(docs.filter((d) => !d.d).length)
    expect(yearBounds([{ d: null }])).toBeNull()
  })

  it('clamps out-of-range and inverted intervals safely', () => {
    const bounds = { min: 2015, max: 2026, undated: 2 }
    expect(clampYearRange(null, bounds)).toEqual({ from: 2015, to: 2026, includeUndated: true })
    expect(clampYearRange({ from: 2028, to: 2010, includeUndated: false }, bounds)).toEqual({
      from: 2015,
      to: 2026,
      includeUndated: false,
    })
    expect(clampYearRange({ from: 2026, to: 2024, includeUndated: false }, bounds)).toEqual({
      from: 2024,
      to: 2026,
      includeUndated: false,
    })
  })

  it('detects filtered vs full ranges and formats labels cleanly', () => {
    const bounds = { min: 2020, max: 2026, undated: 3 }
    expect(isYearFiltered(fullYearRange(bounds), bounds)).toBe(false)
    expect(isYearFiltered({ from: 2025, to: 2026, includeUndated: false }, bounds)).toBe(true)
    expect(isYearFiltered({ from: 2020, to: 2026, includeUndated: false }, bounds)).toBe(true)
    expect(isYearFiltered({ from: 2020, to: 2026, includeUndated: false }, { min: 2020, max: 2026, undated: 0 })).toBe(false)
    expect(formatYearRange({ from: 2026, to: 2026, includeUndated: false })).toBe('2026')
    expect(formatYearRange({ from: 2025, to: 2026, includeUndated: false })).toBe('2025–2026')
  })

  it('returns the original reference when unfiltered and filters strictly with/without undated docs', () => {
    const sample = [
      synthRow({ id: 's000000000001', d: '2021-03-01' }),
      synthRow({ id: 's000000000002', d: '2025' }),
      synthRow({ id: 's000000000003', d: '2026-10-12' }),
      synthRow({ id: 's000000000004', d: null }),
    ]
    const bounds = yearBounds(sample)!
    expect(filterByYear(sample, fullYearRange(bounds), bounds)).toBe(sample)

    const only2526 = filterByYear(sample, { from: 2025, to: 2026, includeUndated: false }, bounds)
    expect(only2526.map((d) => d.id)).toEqual(['s000000000002', 's000000000003'])

    const withUndated = filterByYear(sample, { from: 2025, to: 2026, includeUndated: true }, bounds)
    expect(withUndated.map((d) => d.id)).toEqual(['s000000000002', 's000000000003', 's000000000004'])
    expect(matchesYearRange({ d: null }, { from: 2025, to: 2026, includeUndated: false })).toBe(false)
    expect(matchesYearRange({ d: null }, { from: 2025, to: 2026, includeUndated: true })).toBe(true)
  })

  it('keeps docs and aligned techRows strictly in lockstep', () => {
    const bounds = yearBounds(docs)!
    const r = { from: 2026, to: 2026, includeUndated: false }
    const res = filterAlignedByYear(docs, techRows, r, bounds)
    expect(res.docs.length).toBe(res.aligned.length)
    expect(res.docs.length).toBeGreaterThan(0)
    expect(res.docs.length).toBeLessThan(docs.length)
    for (let i = 0; i < res.docs.length; i++) {
      expect(docYear(res.docs[i])).toBe(2026)
      const origIdx = docs.indexOf(res.docs[i])
      expect(res.aligned[i]).toBe(techRows[origIdx])
    }
  })

  it('clamps separated thumbs, updates includeUndated transitions, and pivots out of single-year drags', () => {
    const bounds = { min: 2004, max: 2026, undated: 632 }
    const full = fullYearRange(bounds)

    // Narrowing from full turns includeUndated off by default
    const narrowed = updateYearThumb(full, bounds, 'to', 2024)
    expect(narrowed).toEqual({ from: 2004, to: 2024, includeUndated: false })

    // Preserves explicit +undated choice while staying narrowed
    const withUndated = { ...narrowed, includeUndated: true }
    expect(updateYearThumb(withUndated, bounds, 'from', 2020)).toEqual({
      from: 2020,
      to: 2024,
      includeUndated: true,
    })

    // Clamps separated thumbs so they do not invert without a pivot
    expect(updateYearThumb({ from: 2020, to: 2024, includeUndated: false }, bounds, 'from', 2026)).toEqual({
      from: 2024,
      to: 2024,
      includeUndated: false,
    })
    expect(updateYearThumb({ from: 2020, to: 2024, includeUndated: false }, bounds, 'to', 2015)).toEqual({
      from: 2020,
      to: 2020,
      includeUndated: false,
    })

    // Dragging back to the full span restores includeUndated
    expect(updateYearThumb(narrowed, bounds, 'to', 2026)).toEqual(full)

    // Pivot drag from stacked single-year ranges widens smoothly in EITHER direction
    for (const y of [2004, 2015, 2025, 2026]) {
      const collapsed = { from: y, to: y, includeUndated: false }
      if (y > bounds.min) {
        expect(updateYearThumb(collapsed, bounds, 'to', y - 2, y)).toEqual({
          from: y - 2,
          to: y,
          includeUndated: false,
        })
      }
      if (y < bounds.max) {
        expect(updateYearThumb(collapsed, bounds, 'from', y + 1, y)).toEqual({
          from: y,
          to: y + 1,
          includeUndated: false,
        })
      }
    }

    // Pointer X mapping clamps cleanly to min/max and maps midpoint accurately
    expect(yearFromPointerX(0, 100, 140, bounds)).toBe(2004)
    expect(yearFromPointerX(107, 100, 140, bounds)).toBe(2004)
    expect(yearFromPointerX(170, 100, 140, bounds)).toBe(2015)
    expect(yearFromPointerX(233, 100, 140, bounds)).toBe(2026)
    expect(yearFromPointerX(500, 100, 140, bounds)).toBe(2026)

    // Overlap picking: adjacent years (e.g. 2014–2015 or 2025–2026) let the user grab Start year
    // on the left half and End year on the right half; stacked thumbs pivot; separated thumbs return null.
    expect(pickOverlapDrag({ from: 2004, to: 2026, includeUndated: true }, bounds, 150, 100, 140)).toBeNull()
    expect(pickOverlapDrag({ from: 2015, to: 2015, includeUndated: false }, bounds, 170, 100, 140)).toEqual({
      mode: 'pivot',
      year: 2015,
    })
    // At 2014–2015 (fromX ≈ 164.3, toX = 170, midX ≈ 167.1): pressing on Start center picks 'from'
    expect(pickOverlapDrag({ from: 2014, to: 2015, includeUndated: false }, bounds, 164.3, 100, 140)).toEqual({
      mode: 'thumb',
      thumb: 'from',
    })
    expect(pickOverlapDrag({ from: 2014, to: 2015, includeUndated: false }, bounds, 170, 100, 140)).toEqual({
      mode: 'thumb',
      thumb: 'to',
    })
    // At 2025–2026 (fromX ≈ 227.3, toX = 233, midX ≈ 230.1): pressing on Start center picks 'from'
    expect(pickOverlapDrag({ from: 2025, to: 2026, includeUndated: false }, bounds, 227.3, 100, 140)).toEqual({
      mode: 'thumb',
      thumb: 'from',
    })
    expect(pickOverlapDrag({ from: 2025, to: 2026, includeUndated: false }, bounds, 233, 100, 140)).toEqual({
      mode: 'thumb',
      thumb: 'to',
    })
  })
})

describe('year filter across views (fixture render)', () => {
  const only2026 = { from: 2026, to: 2026, includeUndated: false }

  it('narrows Models, shows reset and +undated controls, and keeps row/cell totals aligned', () => {
    const fullHtml = render(createElement(MatrixPage, { core, docs }))
    expect(fullHtml).toContain('data-year-filtered="0"')
    expect(fullHtml).toContain('class="yr-extras is-hidden" aria-hidden="true"')

    const html = render(createElement(MatrixPage, { core, docs, yearRange: only2026, onYearRangeChange: () => {} }))
    expect(html).toContain('data-year-from="2026" data-year-to="2026" data-year-filtered="1"')
    expect(html).toContain('class="yr-extras" aria-hidden="false"')
    expect(html).toContain('>All</button>')
    expect(html).toContain('+undated')
    expect(html).toContain('published 2026')
    for (const m of html.matchAll(/data-row="([^"]+)" data-total="(\d+)"/g))
      expect(html, m[1]).toContain(`data-row="${m[1]}" data-col="mentioned" data-count="${m[2]}"`)
  })

  it('narrows Techniques, updates column-header data-total, and preserves no-ratio/no-percentage rules', () => {
    const fullHtml = render(createElement(TechniquesView, { core, docs, techniques, techRows }))
    const html = render(
      createElement(TechniquesView, { core, docs, techniques, techRows, yearRange: only2026, onYearRangeChange: () => {} }),
    )
    expect(html).toContain('data-year-from="2026" data-year-to="2026"')
    expect(html).toContain('>All</button>')
    expect(html).toContain('published 2026')
    expect(html).toContain('no documents published 2026 were found in this release')
    const colTotals = (s: string) =>
      [...s.matchAll(/<th[^>]*data-col="([^"]+)"[^>]*data-total="(\d+)"/g)].map((m) => [m[1], Number(m[2])] as const)
    const before = colTotals(fullHtml)
    const after = colTotals(html)
    expect(before.length).toBeGreaterThan(0)
    expect(after.length).toBe(before.length)
    expect(after.some(([, n], i) => n < before[i][1])).toBe(true)
    const text = html.replace(/<[^>]*>/g, ' ')
    expect(text).not.toMatch(/\d\s*%/)
    expect(text).not.toMatch(/\d[\d,]*\s+of\s+\d/)
  })

  it('narrows Documents matching count by the selected year interval', () => {
    const expected = docs.filter((d) => docYear(d) === 2026).length
    const html = render(createElement(DocsPage, { core, docs, yearRange: only2026, onYearRangeChange: () => {} }))
    expect(html).toContain(`data-matching="${expected}"`)
    expect(html).toContain(`${expected} of ${docs.length} documents match`)
  })

  it('respects controlled yearRange even when onYearRangeChange is omitted', () => {
    const mHtml = render(createElement(MatrixPage, { core, docs, yearRange: only2026 }))
    const tHtml = render(createElement(TechniquesView, { core, docs, techniques, techRows, yearRange: only2026 }))
    const dHtml = render(createElement(DocsPage, { core, docs, yearRange: only2026 }))
    expect(mHtml).toContain('data-year-from="2026" data-year-to="2026"')
    expect(tHtml).toContain('data-year-from="2026" data-year-to="2026"')
    expect(dHtml).toContain('data-year-from="2026" data-year-to="2026"')
  })
})
