// `#/` — the Models view: the matrix of catalogue models against roles, document types or
// organisations.
//
// Rows are the models catalogue, pruned to the nodes with documents and collapsed to the catalogue's
// roots by default; a row stands for its whole subtree, so a family row holds every document that
// gives a role to any model under it. Columns are one of three axes — the ten roles, the providers'
// document types, or the organisation columns of core.json. A cell click opens the drawer with that
// cell's documents.
//
// All the aggregation lives in matrix.ts (pure, tested against the fixture); this file is geometry,
// state and the notes. The aggregate covers every node with documents, so expanding a row only
// re-renders; switching the axis is one pass over the memoised per-document folds; switching the lens
// only repaints.
//
// Hooks for automated checks: the matrix root carries `data-axis` and `data-lens`; each row header
// `data-row` and `data-total`; each cell `data-row`, `data-col` and `data-count`.

import type { CSSProperties } from 'react'
import { useDeferredValue, useMemo, useState } from 'react'
import { MatrixDrawer } from './MatrixDrawer'
import { RoleBadge } from './RoleBadge'
import type { Core, Docs } from './contracts'
import type { MatrixInitial } from './initialSnapshots'
import type { ColumnAxis, ColumnDef, LensKey, MatrixCell, MatrixRow } from './matrix'
import {
  LENSES,
  buildAggregate,
  buildRows,
  cellMax,
  cellSummary,
  cellText,
  columns as axisColumns,
  compact,
  expandableRows,
  lensFor,
  nodeStats,
  unknownNodes,
} from './matrix'
import { HowToRead, LabelsNote, useDocumentTitle } from './PageFurniture'
import { useDrawerHistory } from './useHash'
import type { Lens } from './palette'
import { ROLES, ROLE_GLOSS, STRENGTH_GLOSS, STRENGTH_LABEL, cellStyle, paintDensity, roleLegendTooltip } from './palette'
import type { Aggregate } from './rollup'
import { COUNTING_RULE } from './rollup'
import { buildVocabIndex, nodeLabel } from './vocab'
import { YearFilterControl } from './YearFilterControl'
import type { YearRange } from './yearFilter'
import { clampYearRange, filterByYear, formatYearRange, isYearFiltered, yearBounds } from './yearFilter'
import './matrix.css'

const AXES: { key: ColumnAxis; label: string; intro: string; note: string }[] = [
  {
    key: 'roles',
    label: 'roles',
    intro: 'each column a role a model can play in a document, and each cell counts the documents that give a model of the row that role',
    note: 'Columns are the ten roles a model can play in a document.',
  },
  {
    key: 'doctypes',
    label: 'document types',
    intro: 'each column a document type, and each cell counts the documents of that type that name a model of the row',
    note: 'Columns are the document types the bibliographic providers give.',
  },
  {
    key: 'orgs',
    label: 'organisations',
    intro: 'each column an organisation, and each cell counts the documents from that organisation that name a model of the row',
    // Says "columns overlap" out loud because this is the only axis where they do, and a reader who
    // adds a row up and passes the row total should find the reason here.
    note:
      'Columns are organisations: published on the organisation’s own blog or card page, or named in the byline affiliations of a paper; units count for their parent organisation. Columns overlap — a paper with authors from three organisations counts under each.',
  },
]

export function MatrixPage({
  core,
  docs,
  initialSnapshot,
  docsProgress,
  yearRange,
  onYearRangeChange,
}: {
  core: Core
  docs: Docs | null
  initialSnapshot?: MatrixInitial | null
  docsProgress?: { loaded: number; total: number } | null
  yearRange?: YearRange | null
  onYearRangeChange?: (next: YearRange) => void
}) {
  useDocumentTitle('Models')
  const [axis, setAxis] = useState<ColumnAxis>('roles')
  const [lens, setLens] = useState<LensKey>('docs')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [localYear, setLocalYear] = useState<YearRange | null>(null)
  const [sel, openCell, closeCell] = useDrawerHistory<{ row: string; col: string }>()

  const bounds = useMemo(() => (docs ? yearBounds(docs) : (initialSnapshot?.bounds ?? null)), [docs, initialSnapshot])
  const activeYear = yearRange !== undefined ? yearRange : localYear
  const deferredYear = useDeferredValue(activeYear)
  const setYear = (next: YearRange) => {
    if (onYearRangeChange) onYearRangeChange(next)
    else setLocalYear(next)
    closeCell()
  }
  const filteredDocs = useMemo(
    () => (docs ? filterByYear(docs, deferredYear, bounds) : null),
    [docs, deferredYear, bounds],
  )
  const yearActive =
    bounds !== null && deferredYear !== null && isYearFiltered(clampYearRange(deferredYear, bounds), bounds)
  const yearLabel =
    bounds !== null && deferredYear !== null ? formatYearRange(clampYearRange(deferredYear, bounds)) : ''
  const useInitial = Boolean(initialSnapshot && !yearActive && !docs)

  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const stats = useMemo(
    () => (useInitial ? initialSnapshot!.stats : filteredDocs ? nodeStats(filteredDocs, vocab) : (initialSnapshot?.stats ?? new Map<string, number>())),
    [useInitial, initialSnapshot, filteredDocs, vocab],
  )
  const drift = useMemo(() => (docs ? unknownNodes(docs, vocab) : []), [docs, vocab])

  const rows = useMemo(() => buildRows(vocab, stats, expanded), [vocab, stats, expanded])
  const cols = useMemo(() => axisColumns(axis, core), [axis, core])
  const agg = useMemo(
    () =>
      useInitial
        ? initialSnapshot!.agg[axis]
        : filteredDocs
          ? buildAggregate(filteredDocs, vocab, axis, core)
          : (initialSnapshot?.agg[axis] ?? { cells: new Map(), rowKeys: [], colKeys: [], get: () => undefined }),
    [useInitial, initialSnapshot, filteredDocs, vocab, axis, core],
  )
  const max = useMemo(() => cellMax(agg, rows), [agg, rows])
  const paint = useMemo(() => lensFor(lens, max), [lens, max])
  const docCount = filteredDocs ? filteredDocs.length : core.counts.docs
  const withModels = useMemo(() => {
    if (!yearActive || !filteredDocs) return core.counts.with_models
    let n = 0
    for (let i = 0; i < filteredDocs.length; i++) {
      for (const _ in filteredDocs[i].r) {
        n += 1
        break
      }
    }
    return n
  }, [yearActive, filteredDocs, core.counts.with_models])

  const expandable = useMemo(() => expandableRows(vocab, stats), [vocab, stats])
  const allExpanded = expandable.size > 0 && expanded.size >= expandable.size
  const toggle = (id: string): void =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  const selCell = sel ? agg.get(sel.row, sel.col) : undefined
  const selCol = sel ? cols.find((c) => c.key === sel.col) : undefined
  const lensNote = LENSES.find((l) => l.key === lens)?.note ?? ''
  const axisNote = AXES.find((a) => a.key === axis)?.note ?? ''
  // Columns with nothing in them stay on screen (an organisation column with no document IS the
  // finding) but are drawn back, so the reader can tell "empty" from "not asked about".
  const emptyCols = useMemo(
    () => new Set(cols.filter((c) => !hasAnyDoc(agg, c.key)).map((c) => c.key)),
    [cols, agg],
  )

  return (
    <div className="matrixpage">
      <div className="mxhead">
        <h1 className="sr-only">
          Models — models × {AXES.find((a) => a.key === axis)?.label}
        </h1>
        <div className="ctrls ctrlbar">
          <span className="lbl" id="mx-axis">
            Columns
          </span>
          <span className="btngroup" role="group" aria-labelledby="mx-axis">
            {AXES.map((a) => (
              <button
                key={a.key}
                type="button"
                className={`chip ${axis === a.key ? 'on' : ''}`}
                aria-pressed={axis === a.key}
                onClick={() => {
                  setAxis(a.key)
                  closeCell()
                }}
              >
                {a.label}
              </button>
            ))}
          </span>
          <span className="lbl" id="mx-lens">
            Lens
          </span>
          <span className="btngroup" role="group" aria-labelledby="mx-lens">
            {LENSES.map((l) => (
              <button
                key={l.key}
                type="button"
                className={`chip ${lens === l.key ? 'on' : ''}`}
                aria-pressed={lens === l.key}
                onClick={() => setLens(l.key)}
                title={l.note}
              >
                {l.label}
              </button>
            ))}
          </span>
          <button
            type="button"
            className="chip"
            onClick={() => setExpanded(allExpanded ? new Set() : new Set(expandable))}
            title="every catalogue node with documents, or the top level only"
          >
            {allExpanded ? '▸ collapse all' : '▾ expand all'}
          </button>
          <YearFilterControl bounds={bounds} range={activeYear} onChange={setYear} />
        </div>
        {/* At most two short sentences above the grid: what it shows and what the labels are. The
            counting rule and the caveats are in "How to read this", below the grid. */}
        <p className="vintro" id="mx-intro">
          Each row is a model or family, {AXES.find((a) => a.key === axis)?.intro}
          {yearActive ? `, published ${yearLabel}` : ''}. Labels are LLM-generated and have not been
          individually verified.
        </p>
        {drift.length > 0 ? (
          <div className="warn">
            {drift.length} model ids in the document rows are not in this catalogue and have no row:{' '}
            {drift.slice(0, 6).join(', ')}
            {drift.length > 6 ? ', …' : ''}
          </div>
        ) : null}
        <Legend lens={lens} max={max} />
      </div>

      <div className="mwrap">
        <table className="mtable" data-axis={axis} data-lens={lens} aria-describedby="mx-intro">
          <thead>
            <tr>
              <th className="mcorner" scope="col">
                {/* The number after each row label is the row total, so the corner names it. */}
                <span className="muted">Model · documents in subtree</span>
              </th>
              {cols.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  className={`mch ${emptyCols.has(c.key) ? 'empty' : ''}`}
                  title={c.title}
                  data-col={c.key}
                >
                  <span className="mchl">{c.label}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <Row
                key={row.id}
                row={row}
                cols={cols}
                agg={agg}
                lens={lens}
                paintCell={paint}
                label={nodeLabel(vocab, row.id)}
                gloss={vocab.byId.get(row.id)?.gloss ?? null}
                expanded={expanded.has(row.id)}
                onToggle={() => toggle(row.id)}
                onPick={(col) => openCell({ row: row.id, col })}
                selected={sel?.row === row.id ? sel.col : null}
                axis={axis}
              />
            ))}
          </tbody>
        </table>
        {rows.length === 0 ? (
          <div className="emptynote muted">
            {yearActive ? `No catalogue model has a document in ${yearLabel}.` : 'No catalogue model has a document in this export.'}
          </div>
        ) : null}
      </div>
      <div className="fstat mxfoot">
        {rows.length.toLocaleString()} {rows.length === 1 ? 'row' : 'rows'} · {cols.length}{' '}
        {cols.length === 1 ? 'column' : 'columns'} · {docCount.toLocaleString()} documents
        {yearActive ? ` (${yearLabel})` : ''}, {withModels.toLocaleString()} with a model
      </div>

      <HowToRead extra={<RoleGlossary />}>
        <li>
          <b>Counted.</b> {COUNTING_RULE} Cells and row totals count documents; a family row counts each
          document about any model under it once.
        </li>
        <li>
          <b>Columns and shading.</b> {axisNote} {lensNote[0].toUpperCase() + lensNote.slice(1)}.
        </li>
        <li>
          <b>Caveats.</b> An empty cell means no evidence was found in this release, not that the thing is
          absent. Counts follow how much is published about a model.
        </li>
        <li>
          <b>Labels.</b> <LabelsNote core={core} />
        </li>
      </HowToRead>

      {sel && selCell && selCell.docs > 0 ? (
        <MatrixDrawer
          core={core}
          docs={filteredDocs}
          docsProgress={docsProgress}
          axis={axis}
          cell={selCell}
          rowId={sel.row}
          colKey={sel.col}
          colLabel={selCol?.label ?? sel.col}
          colTitle={selCol?.title ?? ''}
          vocab={vocab}
          onClose={closeCell}
        />
      ) : null}
    </div>
  )
}

function hasAnyDoc(agg: Aggregate<MatrixCell>, colKey: string): boolean {
  for (const row of agg.cells.values()) {
    const cell = row.get(colKey)
    if (cell && cell.docs > 0) return true
  }
  return false
}

function Row({
  row,
  cols,
  agg,
  lens,
  paintCell,
  label,
  gloss,
  expanded,
  onToggle,
  onPick,
  selected,
  axis,
}: {
  row: MatrixRow
  cols: readonly ColumnDef[]
  agg: Aggregate<MatrixCell>
  lens: LensKey
  axis: ColumnAxis
  paintCell: Lens<MatrixCell>
  label: string
  gloss: string | null
  expanded: boolean
  onToggle: () => void
  onPick: (col: string) => void
  selected: string | null
}) {
  return (
    <tr className={`mrow d${Math.min(row.depth, 3)}`}>
      <th
        className="mrh"
        scope="row"
        style={{ paddingLeft: 6 + row.depth * 13 }}
        data-row={row.id}
        data-total={row.count}
      >
        {row.kids > 0 ? (
          <button
            type="button"
            className="mtw"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-label={`${expanded ? 'collapse' : 'expand'} ${label}`}
            title={`${expanded ? 'collapse' : 'expand'} ${row.kids} child node${row.kids === 1 ? '' : 's'} with documents`}
          >
            {expanded ? '▾' : '▸'}
          </button>
        ) : (
          <span className="mtw ph" />
        )}
        <a href={`#/model/${encodeURIComponent(row.id)}`} title={gloss ?? row.id}>
          {label}
        </a>
        <span className="mrn muted">{compact(row.count)}</span>
      </th>
      {cols.map((c) => {
        const cell = agg.get(row.id, c.key)
        if (!cell || cell.docs === 0) return <td key={c.key} className="mc empty" />
        const p = paintCell(cell)
        const what = `${label} × ${c.label} — ${cellSummary(cell)}`
        const text = cellText(lens, cell, axis)
        // The cell is a button inside the <td> so it is reachable and operable by keyboard; the click
        // handler stays on the <td> (a click on the button bubbles to it), so a pointer anywhere in
        // the cell opens the drawer as before.
        return (
          <td
            key={c.key}
            className={`mc paint ${selected === c.key ? 'sel' : ''}`}
            style={cellStyle(p) as CSSProperties}
            title={what}
            data-row={row.id}
            data-col={c.key}
            data-count={cell.docs}
            onClick={() => onPick(c.key)}
          >
            <button type="button" className="mcb" aria-label={`${text} — ${what}`} aria-pressed={selected === c.key}>
              {text}
            </button>
          </td>
        )
      })}
    </tr>
  )
}

/** The legend is painted by the same lens functions as the cells, so the two cannot drift. */
function Legend({ lens, max }: { lens: LensKey; max: number }) {
  if (lens === 'roles') {
    return (
      <div className="mlegend">
        {ROLES.map((r) => (
          <span key={r} className="leg" title={roleLegendTooltip(r)}>
            <RoleBadge role={r} strength={4} title={roleLegendTooltip(r)} /> {r}
          </span>
        ))}
        <span className="leg muted">shade = strength 1–4 (prominence of the role in the document)</span>
      </div>
    )
  }
  const ticks = [1, 10, 100, 1000].filter((n) => n < max).concat(max > 0 ? [max] : [])
  return (
    <div className="mlegend">
      {ticks.map((n) => {
        const p = paintDensity(n, max)
        return (
          <span key={n} className="leg">
            <i className="paint" style={cellStyle(p) as CSSProperties} /> {compact(n)}
          </span>
        )
      })}
      <span className="leg muted">documents per cell, log-shaded</span>
    </div>
  )
}

/** The role definitions and the strength scale as visible text, for readers who cannot hover the
 *  chips and column headers that carry them as tooltips (keyboard, touch, screen readers). */
function RoleGlossary() {
  return (
    <details className="mglossary">
      <summary>What the roles and strengths mean</summary>
      <dl>
        {ROLES.map((r) => (
          <div key={r}>
            <dt>
              <RoleBadge role={r} strength={3} title={roleLegendTooltip(r)} /> {r}
            </dt>
            <dd>{ROLE_GLOSS[r]}</dd>
          </div>
        ))}
      </dl>
      <p className="muted">
        Strength is the prominence of the role in the document, 1–4:{' '}
        {[1, 2, 3, 4].map((i) => `${i} ${STRENGTH_LABEL[i]} (${STRENGTH_GLOSS[i]})`).join('; ')}.
      </p>
    </details>
  )
}
