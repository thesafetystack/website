// `#/techniques` — safety-technique groups against AI models.
//
// Rows: under three kind headings, the groups of the technique grouping (a DRAFT editorial grouping
// of the release's techniques taxonomy, export/technique-groups-*.yaml), or its families; a row
// expands to the level below, down to the techniques. Columns: the twelve model families with the
// most documents plus "Other models", or the ten makers with the most documents plus "Other makers".
// A cell counts distinct documents that count for the column (the matrix's rule) and carry a
// technique of the row (any role, or used in the document's own work). techniques.ts holds the fold
// and the counting rule; this file is state, geometry and the notes.
//
// The page loads its own files (techniques.json, techs/<k>.json) after the document rows the App
// gate already loaded, so no other route waits for them.
//
// Hooks for automated checks: the table carries `data-view="techniques"`, `data-level`,
// `data-columns`, `data-rule`; row headers `data-row`, `data-row-level`, `data-total`; column
// headers `data-col`, `data-total`; cells `data-row`, `data-row-level`, `data-col`, `data-count`
// (0 on an empty cell); the drawer `data-drawer`, `data-row`, `data-row-level`, `data-col`,
// `data-count`, its document rows `data-doc-row` and technique chips `data-tech-chip`.

import type { CSSProperties } from 'react'
import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { DataError, hasInitialSnapshots } from './api'
import type { Core, DocRow, Docs } from './contracts'
import type { TechInitial } from './initialSnapshots'
import { compact } from './matrix'
import { HowToRead, LabelsNote, useDocumentTitle } from './PageFurniture'
import { cellStyle, paintDensity } from './palette'
import { loadTechInitial, loadTechniques, loadTechRows } from './techApi'
import type { DocTechRows, Techniques } from './techContracts'
import type { ColumnSet, Rule, TechCellDoc, TechColumn, TechFold, TechNode, TechTree, TopLevel, VisibleRow } from './techniques'
import {
  RULES,
  buildTechTree,
  columnResolver,
  techCellDocs,
  techCellMax,
  techColumns,
  techFold,
  visibleRows,
} from './techniques'
import { useDrawerHistory } from './useHash'
import { useWindow } from './useWindow'
import type { VocabIndex } from './vocab'
import { buildVocabIndex } from './vocab'
import { YearFilterControl } from './YearFilterControl'
import type { YearRange } from './yearFilter'
import { clampYearRange, filterAlignedByYear, formatYearRange, isYearFiltered, yearBounds } from './yearFilter'
import './matrix.css'
import './techniques.css'

/** The one wording for an empty cell on this view: the caption, the legend and every empty cell's
 *  title use it (the shared reading note above the matrix carries no empty-cell sentence here). */
export const EMPTY_CELL_TEXT = 'no documents were found in this release'

export function TechniquesPage({
  core,
  docs,
  docsProgress,
  yearRange,
  onYearRangeChange,
}: {
  core: Core
  docs: Docs | null
  docsProgress?: { loaded: number; total: number } | null
  yearRange?: YearRange | null
  onYearRangeChange?: (next: YearRange) => void
}) {
  useDocumentTitle('Techniques')
  const [techniques, setTechniques] = useState<Techniques | null>(null)
  const [techInitial, setTechInitial] = useState<TechInitial | null>(null)
  const [rows, setRows] = useState<DocTechRows[] | null>(null)
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [error, setError] = useState<unknown>(null)

  useEffect(() => {
    let live = true
    loadTechniques().then(
      (t) => {
        if (!live) return
        setTechniques(t)
        if (hasInitialSnapshots()) {
          loadTechInitial(core, t).then((snap) => {
            if (live) setTechInitial(snap)
            loadTechRows((loaded, total) => live && setProgress({ loaded, total })).then(
              (r) => live && setRows(r),
              (e) => live && setError(e),
            )
          })
        } else {
          loadTechRows((loaded, total) => live && setProgress({ loaded, total })).then(
            (r) => live && setRows(r),
            (e) => live && setError(e),
          )
        }
      },
      (e) => live && setError(e),
    )
    return () => {
      live = false
    }
  }, [core])

  if (error) {
    return (
      <div className="err" role="alert">
        <h1>The technique data could not be loaded</h1>
        <p>The rest of the explorer works without it; this view needs the files the export writes for it.</p>
        <details>
          <summary>Technical detail</summary>
          <code>{error instanceof DataError ? error.message : String(error)}</code>
        </details>
      </div>
    )
  }
  const canRender = techniques !== null && ((docs !== null && rows !== null) || techInitial !== null)
  if (!canRender) {
    return (
      <div className="loading" role="status">
        Loading the technique rows…
        {progress && progress.total > 0
          ? ` ${progress.loaded} of ${progress.total} parts`
          : docsProgress && docsProgress.total > 0
            ? ` ${docsProgress.loaded} of ${docsProgress.total} parts`
            : null}
      </div>
    )
  }
  return (
    <TechniquesView
      core={core}
      docs={docs}
      techniques={techniques}
      techRows={rows}
      initialSnapshot={techInitial}
      techProgress={progress ?? docsProgress}
      yearRange={yearRange}
      onYearRangeChange={onYearRangeChange}
    />
  )
}

/** The view proper, a function of loaded data (what the render tests call). */
export function TechniquesView({
  core,
  docs,
  techniques,
  techRows,
  initialSnapshot,
  techProgress,
  initial = {},
  yearRange,
  onYearRangeChange,
}: {
  core: Core
  docs: Docs | null
  techniques: Techniques
  techRows: readonly DocTechRows[] | null
  initialSnapshot?: TechInitial | null
  techProgress?: { loaded: number; total: number } | null
  /** starting state (the defaults are what a reader gets; tests render the other settings) */
  initial?: { level?: TopLevel; set?: ColumnSet; rule?: Rule; expanded?: string[]; yearRange?: YearRange | null }
  yearRange?: YearRange | null
  onYearRangeChange?: (next: YearRange) => void
}) {
  useDocumentTitle('Techniques')
  const [level, setLevel] = useState<TopLevel>(initial.level ?? 'groups')
  const [set, setSet] = useState<ColumnSet>(initial.set ?? 'families')
  const [rule, setRule] = useState<Rule>(initial.rule ?? 'any')
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set(initial.expanded ?? []))
  const [info, setInfo] = useState<ReadonlySet<string>>(new Set())
  const [localYear, setLocalYear] = useState<YearRange | null>(initial.yearRange ?? null)
  const [sel, openCell, closeCell] = useDrawerHistory<{ row: string; col: number }>()

  const bounds = useMemo(() => (docs ? yearBounds(docs) : (initialSnapshot?.bounds ?? null)), [docs, initialSnapshot])
  const activeYear = yearRange !== undefined ? yearRange : localYear
  const deferredYear = useDeferredValue(activeYear)
  const setYear = (next: YearRange) => {
    if (onYearRangeChange) onYearRangeChange(next)
    else setLocalYear(next)
    closeCell()
  }
  const filtered = useMemo(
    () => (docs && techRows ? filterAlignedByYear(docs, techRows, deferredYear, bounds) : null),
    [docs, techRows, deferredYear, bounds],
  )
  const yearActive =
    bounds !== null && deferredYear !== null && isYearFiltered(clampYearRange(deferredYear, bounds), bounds)
  const yearLabel =
    bounds !== null && deferredYear !== null ? formatYearRange(clampYearRange(deferredYear, bounds)) : ''
  const emptyCellText = yearActive ? `no documents published ${yearLabel} were found in this release` : EMPTY_CELL_TEXT

  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const tree = useMemo(() => buildTechTree(techniques), [techniques])
  const cols = useMemo(() => techColumns(techniques, set), [techniques, set])
  const foldKey = `${set}|${rule}` as const
  const fold = useMemo(
    () =>
      !yearActive && initialSnapshot && !filtered
        ? initialSnapshot.folds[foldKey]
        : filtered
          ? techFold(core, vocab, filtered.docs, filtered.aligned, techniques, set, rule)
          : initialSnapshot!.folds[foldKey],
    [yearActive, initialSnapshot, filtered, foldKey, core, vocab, techniques, set, rule],
  )
  const rows = useMemo(() => visibleRows(tree, level, expanded, fold.rowTotal), [tree, level, expanded, fold])
  // The shading's top end leaves the three kind rows out: they are unions over a whole kind and would
  // otherwise push every group and family cell to the pale end (their own cells clip at full shade).
  const max = useMemo(
    () => techCellMax(fold, tree, rows.filter((r) => !r.key.startsWith('kind:'))),
    [fold, tree, rows],
  )

  const flip = (setter: typeof setExpanded) => (key: string) =>
    setter((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const toggle = flip(setExpanded)
  const toggleInfo = flip(setInfo)

  const ruleDef = RULES.find((r) => r.key === rule) ?? RULES[0]
  const levels: { key: TopLevel; label: string }[] = [
    { key: 'groups', label: `${techniques.groups.length} groups` },
    { key: 'families', label: `${techniques.families.length} families` },
  ]
  const sets: { key: ColumnSet; label: string }[] = [
    { key: 'families', label: 'Model families' },
    { key: 'makers', label: 'Makers' },
  ]

  return (
    <div className="matrixpage techpage">
      <div className="mxhead">
        <h1 className="sr-only">
          Techniques — technique {level} × {set === 'families' ? 'model families' : 'makers'}
        </h1>
        <div className="ctrls ctrlbar">
          <span className="lbl" id="tx-level">
            Rows
          </span>
          <span className="btngroup" role="group" aria-labelledby="tx-level">
            {levels.map((l) => (
              <button
                key={l.key}
                type="button"
                className={`chip ${level === l.key ? 'on' : ''}`}
                aria-pressed={level === l.key}
                onClick={() => setLevel(l.key)}
              >
                {l.label}
              </button>
            ))}
          </span>
          <span className="lbl" id="tx-cols">
            Columns
          </span>
          <span className="btngroup" role="group" aria-labelledby="tx-cols">
            {sets.map((s) => (
              <button
                key={s.key}
                type="button"
                className={`chip ${set === s.key ? 'on' : ''}`}
                aria-pressed={set === s.key}
                onClick={() => {
                  setSet(s.key)
                  closeCell()
                }}
              >
                {s.label}
              </button>
            ))}
          </span>
          <span className="lbl" id="tx-rule">
            Counts
          </span>
          <span className="btngroup" role="group" aria-labelledby="tx-rule">
            {RULES.map((r) => (
              <button
                key={r.key}
                type="button"
                className={`chip ${rule === r.key ? 'on' : ''}`}
                aria-pressed={rule === r.key}
                title={r.note}
                onClick={() => {
                  setRule(r.key)
                  closeCell()
                }}
              >
                {r.label}
              </button>
            ))}
          </span>
          <YearFilterControl bounds={bounds} range={activeYear} onChange={setYear} />
        </div>
        {/* At most two short sentences above the grid; the counting rules and the caveats are in "How to
            read this", below it. */}
        <p className="vintro" id="tx-intro">
          Each cell counts documents that discuss both a model of the column and a technique of the row
          {yearActive ? `, published ${yearLabel}` : ''} (co-occurrence only, not evidence that the technique
          was applied to that model or deployed by its maker). Labels are LLM-generated and have not been
          individually verified.
        </p>
        <Legend max={max} emptyText={emptyCellText} />
      </div>

      <div className="mwrap">
        <table
          className="mtable"
          data-view="techniques"
          data-level={level}
          data-columns={set}
          data-rule={rule}
          aria-describedby="tx-intro"
        >
          <thead>
            <tr>
              <th className="mcorner" scope="col">
                <span className="muted">Technique {level === 'groups' ? 'group' : 'family'} · documents</span>
              </th>
              {cols.map((c, i) => (
                <th key={c.key} scope="col" className="mch" title={c.title} data-col={c.key} data-total={fold.colTotals[i]}>
                  <span className="mchl">{c.label}</span>
                  <span className="tcolt muted">{compact(fold.colTotals[i])}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <TechRowView
                key={r.key}
                row={r}
                node={tree.nodes.get(r.key) as TechNode}
                cols={cols}
                fold={fold}
                max={max}
                expanded={expanded.has(r.key)}
                infoOpen={info.has(r.key)}
                onToggle={() => toggle(r.key)}
                onInfo={() => toggleInfo(r.key)}
                onPick={(col) => openCell({ row: r.key, col })}
                selected={sel?.row === r.key ? sel.col : null}
                emptyText={emptyCellText}
              />
            ))}
          </tbody>
        </table>
      </div>
      <div className="fstat mxfoot">
        {fold.docsWithTechnique.toLocaleString('en')} documents with a technique ({ruleDef.label.toLowerCase()}
        {yearActive ? `, ${yearLabel}` : ''}) · {rows.length} {rows.length === 1 ? 'row' : 'rows'} · {cols.length}{' '}
        {cols.length === 1 ? 'column' : 'columns'}
      </div>

      <TechHowToRead core={core} techniques={techniques} />

      {sel && fold.get(sel.row, sel.col) > 0 ? (
        <TechDrawer
          docs={filtered?.docs ?? null}
          techRows={filtered?.aligned ?? null}
          techProgress={techProgress}
          tree={tree}
          techniques={techniques}
          vocab={vocab}
          set={set}
          cols={cols}
          rule={rule}
          rowKey={sel.row}
          col={sel.col}
          count={fold.get(sel.row, sel.col)}
          onClose={closeCell}
        />
      ) : null}
    </div>
  )
}

function TechRowView({
  row,
  node,
  cols,
  fold,
  max,
  expanded,
  infoOpen,
  onToggle,
  onInfo,
  onPick,
  selected,
  emptyText,
}: {
  row: VisibleRow
  node: TechNode
  cols: readonly TechColumn[]
  fold: TechFold
  max: number
  expanded: boolean
  infoOpen: boolean
  onToggle: () => void
  onInfo: () => void
  onPick: (col: number) => void
  selected: number | null
  emptyText: string
}) {
  const total = fold.rowTotal(node.key)
  const levelNoun = node.level === 'technique' ? 'technique' : node.level
  const about = node.level === 'kind' ? null : node.definition ?? `Technique of the taxonomy (id ${node.id}).`
  const defId = `tdef-${node.level}-${node.id}`
  return (
    <>
      <tr className={`mrow d${Math.min(row.depth, 3)} tl-${node.level}`}>
        <th
          className="mrh"
          scope="row"
          style={{ paddingLeft: 6 + Math.max(0, row.depth - 1) * 13 }}
          data-row={node.id}
          data-row-level={node.level}
          data-total={total}
        >
          {row.expandable ? (
            <button
              type="button"
              className="mtw"
              onClick={onToggle}
              aria-expanded={expanded}
              aria-label={`${expanded ? 'collapse' : 'expand'} ${node.short}`}
              title={`${expanded ? 'collapse' : 'expand'}: ${node.children.length} ${node.level === 'family' ? 'groups' : 'techniques'}`}
            >
              {expanded ? '▾' : '▸'}
            </button>
          ) : node.level === 'kind' ? null : (
            <span className="mtw ph" />
          )}
          <span className="tlabw">
            <span
              className="tlab"
              title={about ? `${node.name}\n${about}` : node.name}
              onClick={row.expandable ? onToggle : undefined}
            >
              {node.short}
            </span>{' '}
            <span className="mrn muted">{compact(total)}</span>
          </span>
          {about ? (
            <button
              type="button"
              className="mtw tinfo"
              aria-expanded={infoOpen}
              aria-controls={infoOpen ? defId : undefined}
              title={`name and definition of this ${levelNoun}`}
              onClick={onInfo}
            >
              i<span className="tsr"> about the {levelNoun} {node.short}</span>
            </button>
          ) : null}
        </th>
        {cols.map((c, i) => {
          const n = fold.get(node.key, i)
          const where = `${node.short} × ${c.label}`
          if (n === 0) {
            return (
              <td
                key={c.key}
                className="mc empty"
                title={`${where}: ${emptyText}`}
                data-row={node.id}
                data-row-level={node.level}
                data-col={c.key}
                data-count={0}
              >
                <span className="tsr">
                  {where}: {emptyText}
                </span>
              </td>
            )
          }
          const text = compact(n)
          const what = `${where}: ${n.toLocaleString('en')} document${n === 1 ? '' : 's'}`
          return (
            <td
              key={c.key}
              className={`mc paint ${selected === i ? 'sel' : ''}`}
              style={cellStyle(paintDensity(n, max)) as CSSProperties}
              title={what}
              data-row={node.id}
              data-row-level={node.level}
              data-col={c.key}
              data-count={n}
              onClick={() => onPick(i)}
            >
              <button type="button" className="mcb" aria-label={`${text} — ${what}`} aria-pressed={selected === i}>
                {text}
              </button>
            </td>
          )
        })}
      </tr>
      {infoOpen && about ? (
        <tr className="mrow tdefrow">
          <td colSpan={cols.length + 1} className="tdef" id={defId}>
            <div className="tdefbox">
              <b>{node.name}</b>
              {node.definition ? ` — ${node.definition}` : ` — ${about}`}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  )
}

function Legend({ max, emptyText }: { max: number; emptyText: string }) {
  const ticks = [1, 10, 100, 1000].filter((n) => n < max).concat(max > 0 ? [max] : [])
  return (
    <div className="mlegend">
      {ticks.map((n) => (
        <span key={n} className="leg">
          <i className="paint" style={cellStyle(paintDensity(n, max)) as CSSProperties} /> {compact(n)}
        </span>
      ))}
      <span className="leg">
        <i className="mc empty tswatch" /> {emptyText}
      </span>
      <span className="leg muted">documents per cell, log-shaded</span>
    </div>
  )
}

/** "How to read this", below the grid: the counting rules of both settings, the caveats, what the
 *  rows are, and who labelled the documents. Each statement once on the page. */
export function TechHowToRead({ core, techniques }: { core: Core; techniques: Techniques }) {
  const c = techniques.counts
  const g = techniques.grouping
  return (
    <HowToRead
      extra={
        <details className="mglossary tgloss">
          <summary>How columns and technique groups are defined</summary>
          <p>{techniques.model_columns.rule}</p>
          <p>
            Grouping notes: “{g.description}” Method: {g.method}.
          </p>
        </details>
      }
    >
      <li>
        <b>Counted.</b> A document carries a technique under “Any role” when its annotation lists it in any
        role, and under “Used in own work” when its own work uses it (strength 2 or more of 4). Technique rows
        flagged <code>quote_unverified</code> (no quote of the row was found in the document’s converted text;{' '}
        {c.quote_unverified_rows.toLocaleString('en')} rows) count under “Any role” and are left out under
        “Used in own work”. A group, family or kind row counts each document once, however many of its
        techniques the document carries; every combination of a document’s models and techniques is counted, so
        one document can appear in many cells. Generic mentions of a whole field (the taxonomy’s{' '}
        {techniques.taxonomy.group_nodes} group nodes, such as red-teaming) are not counted.
      </li>
      <li>
        <b>Columns.</b> A document counts for a model family or a maker when it gives one of its models a role
        at strength 1 or more; named derivatives are not counted, and columns overlap. Column headers give the
        documents per column, row headers the documents per row, with any model or none.
      </li>
      <li>
        <b>Caveats.</b> An empty cell means {EMPTY_CELL_TEXT}, not that nothing is done. Counts follow how much
        is published about a model or a technique.
      </li>
      <li>
        <b>Rows.</b> The rows are an editorial grouping of the project’s technique taxonomy (grouping{' '}
        {g.version} for taxonomy {g.for.version}): an unreviewed draft, not part of the taxonomy itself.{' '}
        {techniques.taxonomy.techniques} techniques in {techniques.groups.length} groups,{' '}
        {techniques.families.length} families and three kinds; the “i” button next to a row shows its name
        and definition.
      </li>
      <li>
        <b>Labels.</b> <LabelsNote core={core} />
      </li>
    </HowToRead>
  )
}

// --- the drawer ----------------------------------------------------------------------------------------

function TechDrawer({
  docs,
  techRows,
  techProgress,
  tree,
  techniques,
  vocab,
  set,
  cols,
  rule,
  rowKey,
  col,
  count,
  onClose,
}: {
  docs: readonly DocRow[] | null
  techRows: readonly DocTechRows[] | null
  techProgress?: { loaded: number; total: number } | null
  tree: TechTree
  techniques: Techniques
  vocab: VocabIndex
  set: ColumnSet
  cols: readonly TechColumn[]
  rule: Rule
  rowKey: string
  col: number
  count: number
  onClose: () => void
}) {
  const node = tree.nodes.get(rowKey) as TechNode
  const items = useMemo(
    () => (docs && techRows ? techCellDocs(docs, techRows, tree, columnResolver(vocab, set, cols), rule, rowKey, col) : null),
    [docs, techRows, tree, vocab, set, cols, rule, rowKey, col],
  )
  const ruleDef = RULES.find((r) => r.key === rule) ?? RULES[0]
  return (
    <aside
      className="mdrawer drawer"
      aria-label="Documents of the selected cell"
      data-drawer=""
      data-row={node.id}
      data-row-level={node.level}
      data-col={cols[col].key}
      data-count={items ? items.length : count}
    >
      <button className="mclose btn outline" type="button" onClick={onClose}>
        Close
      </button>
      <h2>
        <span title={node.name}>{node.short}</span>
        <span className="muted"> × </span>
        <span title={cols[col].title}>{cols[col].label}</span>
      </h2>
      <div className="msub muted">
        {count.toLocaleString('en')} document{count === 1 ? '' : 's'} that count for the column and carry a
        technique of this {node.level}. {ruleDef.label}: {ruleDef.note}. The chips name the
        techniques of the row each document carries.
      </div>
      {items === null ? (
        <div className="loading" role="status">
          Loading document list…
          {techProgress && techProgress.total > 0 ? ` ${techProgress.loaded} of ${techProgress.total} parts` : null}
        </div>
      ) : (
        <>
          {items.length !== count ? (
            <div className="warn">
              The cell counts {count.toLocaleString('en')} documents but {items.length.toLocaleString('en')} were
              found for it.
            </div>
          ) : null}
          <TechDocList items={items} techniques={techniques} />
        </>
      )}
    </aside>
  )
}

const ROW_HEIGHT = 62
const ROW_HEIGHT_PHONE = 112

function usePhone(): boolean {
  const [phone, setPhone] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 759px)')
    if (!mq) return
    const sync = () => setPhone(mq.matches)
    sync()
    mq.addEventListener?.('change', sync)
    return () => mq.removeEventListener?.('change', sync)
  }, [])
  return phone
}

const CHIPS_SHOWN = 3

/** The cell's documents, windowed like DocList, each with chips for the row's techniques it carries. */
function TechDocList({ items, techniques }: { items: readonly TechCellDoc[]; techniques: Techniques }) {
  const rowHeight = usePhone() ? ROW_HEIGHT_PHONE : ROW_HEIGHT
  const { ref, range } = useWindow(items.length, rowHeight)
  const start = Math.min(range.start, items.length)
  const end = Math.min(range.end, items.length)
  return (
    <>
      <p className="listcount muted">
        {items.length.toLocaleString('en')} document{items.length === 1 ? '' : 's'}
        {end - start < items.length ? ' (scroll for more)' : ''}
      </p>
      <div
        className="listbox h-fill"
        ref={ref}
        data-total={items.length}
        data-first={items.length > 0 ? start : undefined}
        data-last={items.length > 0 ? end - 1 : undefined}
      >
        <div style={{ height: items.length * rowHeight, position: 'relative' }}>
          <div style={{ position: 'absolute', top: start * rowHeight, left: 0, right: 0 }}>
            {items.slice(start, end).map(({ doc, techniques: ts }) => (
              <div className="drow tdrow" style={{ height: rowHeight }} key={doc.id} data-doc-row={doc.id}>
                <div className="drow1">
                  <a className="dtitle" href={`#/doc/${encodeURIComponent(doc.id)}`}>
                    {doc.t || <span className="muted">(untitled)</span>}
                  </a>
                </div>
                <div className="tdrow2">
                  <span className="ddate">{doc.d ?? 'undated'}</span>
                  {ts.slice(0, CHIPS_SHOWN).map((t) => (
                    <span className="chipsm tchip" key={t} data-tech-chip={techniques.techniques[t].id} title={techniques.techniques[t].name}>
                      {techniques.techniques[t].name}
                    </span>
                  ))}
                  {ts.length > CHIPS_SHOWN ? (
                    <span
                      className="muted"
                      title={ts
                        .slice(CHIPS_SHOWN)
                        .map((t) => techniques.techniques[t].name)
                        .join('\n')}
                    >
                      +{ts.length - CHIPS_SHOWN}
                    </span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  )
}

