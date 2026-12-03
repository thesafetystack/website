// The subtree timeline: every document that says something about this node or its descendants, as a
// dot on a publication-date axis, over the lifecycle dates of the subtree's models.
//
// Hand-rolled SVG in the strata `Stratigraph.tsx` idiom — a fixed-width plot inside a scroller, one
// pass over a precomputed layout, `<title>` for tooltips, no chart library. All of the arithmetic
// that matters lives in `subtreeRollup.buildTimelineModel` and `partialDate`; this file is geometry.
//
// Three bands, because the data has three different kinds of certainty and stacking them would lie:
//
//   docs          dots at their publication day, coloured by the highest-precedence role the doc
//                 carries anywhere in the subtree
//   year-only     hollow dots for the year-inferred dates, spread across their year (partialDate.ts:
//                 a position inside the year is a claim the release does not make)
//   lifecycle     released / announced ticks for the subtree's models; a month- or year-granularity
//                 date also draws the span it covers, so "2024" reads as a year and not as 1 January

import type { CSSProperties } from 'react'
import { flatStyle, markStyle, orgShade } from './palette'
import { spreadOf } from './partialDate'
import type { TimelineModel } from './subtreeRollup'
import { pickLabels } from './subtreeRollup'

const W = 980
const L = 78
const R = 18
const TOP = 24
const DOT_BAND = 104
const YEAR_BAND = 34
const MARK_BAND = 70
const LABEL_GAP = 76 // px between two marker labels before the later one is dropped to a tooltip

/** Lifecycle markers are drawn in the reserved neutral band (DESIGN §4: orgs and models get shades
 *  that can never be mistaken for a role hue). One shade, not a ramp — the markers all mean the same
 *  thing, and colouring them differently would imply a distinction that is not there. */
const MARKER_STYLE = flatStyle(orgShade(1, 2, 'light'), orgShade(1, 2, 'dark')) as CSSProperties

export function Timeline({ model }: { model: TimelineModel }) {
  const [from, to] = model.domain
  const plotW = W - L - R
  const x = (frac: number) => L + ((frac - from) / (to - from)) * plotW

  const dotTop = TOP
  const yearTop = dotTop + DOT_BAND
  const markTop = yearTop + YEAR_BAND
  const height = markTop + MARK_BAND

  const dayDots = model.dots.filter((d) => !d.yearOnly)
  const yearDots = model.dots.filter((d) => d.yearOnly)
  const markerX = model.markers.map((m) => x(m.date.start))
  const labelled = pickLabels(markerX, LABEL_GAP)

  // One delegated handler rather than one closure per dot: a large family has tens of thousands.
  const open = (e: { target: unknown }) => {
    const el = e.target as Element | null
    const hash = el?.closest?.('[data-href]')?.getAttribute('data-href')
    if (hash) window.location.hash = hash
  }

  return (
    <div className="tlwrap">
      <div className="tlscroll" tabIndex={0} role="region" aria-label="Publication timeline (scrolls sideways)">
        <svg
          width={W}
          height={height}
          className="tlsvg"
          role="img"
          aria-label="publication timeline"
          onClick={open}
          data-dots={model.dots.length}
        >
          {model.years.map((year) => (
            <g key={year}>
              <line x1={x(year)} y1={TOP - 8} x2={x(year)} y2={height - 26} className="tlgrid" />
              <text x={x(year)} y={TOP - 12} className="tlyear" textAnchor="middle">
                {year}
              </text>
            </g>
          ))}

          <rect x={L} y={yearTop} width={plotW} height={YEAR_BAND} className="tlyearband" />
          <text x={L - 8} y={dotTop + 12} className="tlband" textAnchor="end">
            docs
          </text>
          <text x={L - 8} y={yearTop + 20} className="tlband" textAnchor="end">
            year-only
          </text>
          <text x={L - 8} y={markTop + 14} className="tlband" textAnchor="end">
            lifecycle
          </text>

          {dayDots.map((d) => (
            <circle
              key={d.id}
              cx={x(d.x)}
              cy={dotTop + 7 + bandJitter(d.id) * (DOT_BAND - 16)}
              r={2.7}
              className={d.role ? 'tldot paint-mark' : 'tldot norole'}
              style={d.role ? (markStyle(d.role, d.strength) as CSSProperties) : undefined}
              data-href={`#/doc/${encodeURIComponent(d.id)}`}
            >
              <title>{dotTitle(d)}</title>
            </circle>
          ))}

          {yearDots.map((d) => (
            <circle
              key={d.id}
              cx={x(d.x)}
              cy={yearTop + 8 + bandJitter(d.id) * (YEAR_BAND - 16)}
              r={3.1}
              className={d.role ? 'tldot hollow paint-mark' : 'tldot hollow norole'}
              style={d.role ? (markStyle(d.role, d.strength) as CSSProperties) : undefined}
              data-href={`#/doc/${encodeURIComponent(d.id)}`}
            >
              <title>{dotTitle(d)}</title>
            </circle>
          ))}

          {model.markers.map((m, i) => {
            const mx = markerX[i]
            const spanW = Math.max(1.5, x(m.date.end) - mx)
            return (
              <g
                key={`${m.node}:${m.kind}`}
                className="tlmark paint-mark"
                style={MARKER_STYLE}
                data-href={`#/model/${encodeURIComponent(m.node)}`}
              >
                <line
                  x1={mx}
                  y1={markTop}
                  x2={mx}
                  y2={markTop + 13}
                  strokeWidth={m.kind === 'released' ? 1.6 : 1}
                  strokeDasharray={m.kind === 'released' ? undefined : '2 2'}
                />
                {/* The width of what the date actually says: a day is a hairline, "2024" is a year
                    wide. Drawn for every marker so the reader can see which dates are precise. */}
                <rect
                  x={mx}
                  y={markTop + 13}
                  width={spanW}
                  height={2.5}
                  opacity={m.date.gran === 'day' ? 0.9 : 0.35}
                />
                {labelled[i] ? (
                  <text x={mx + 3} y={markTop + 28} className="tlmlabel">
                    {m.label}
                    {m.kind === 'announced' ? ' ·ann' : ''}
                  </text>
                ) : null}
                <title>{markerTitle(m)}</title>
              </g>
            )
          })}
        </svg>
      </div>
      <div className="tllegend muted">
        <span>
          <i className="lgdot" /> one document, coloured by its strongest role over the subtree
        </span>
        <span>
          <i className="lgdot hollow" /> year-only publication date, spread across its year
        </span>
        <span>
          <i className="lgtick paint" style={MARKER_STYLE} /> released · dashed = announced ·
          bar = what the date's granularity actually covers
        </span>
        <span>
          {model.dots.length.toLocaleString()} dated documents
          {model.yearOnly > 0 ? ` (${model.yearOnly.toLocaleString()} year-only)` : ''} ·{' '}
          {model.markers.length} lifecycle dates
          {model.undated > 0 ? ` · ${model.undated.toLocaleString()} undated documents not shown` : ''}
          {model.unparsedMarkers > 0
            ? ` · ${model.unparsedMarkers} lifecycle dates unparseable`
            : ''}
        </span>
      </div>
    </div>
  )
}

function dotTitle(d: { title: string; text: string; yearOnly: boolean; role: string | null; strength: number }): string {
  const when = d.yearOnly ? `${d.text} (year only)` : d.text
  const role = d.role ? `${d.role} ${d.strength}/4` : 'no role'
  return `${when} — ${role}\n${d.title || '(untitled)'}`
}

function markerTitle(m: { label: string; kind: string; date: { text: string; gran: string } }): string {
  const gran = m.date.gran === 'day' ? '' : ` (${m.date.gran} granularity)`
  return `${m.label} ${m.kind} ${m.date.text}${gran}`
}

/** Vertical position inside a band. The same deterministic hash as the horizontal spread, keyed on a
 *  different string so a dot's x and y do not correlate into diagonal stripes. */
function bandJitter(id: string): number {
  return spreadOf(`y:${id}`)
}
