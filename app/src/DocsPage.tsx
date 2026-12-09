// `#/docs` — the corpus list. Every filter is a client-side pass over the 43,826 document rows; there
// is no server, so "rows × predicates per keystroke" is the actual cost model. It stays well under a
// frame budget because the expensive parts are precomputed once: the lower-cased search text of every
// row, the organisation ancestor closure, and the model subtree of the selected node.
//
// Row rendering and windowing live in DocList — this file is the filter logic (`filterDocs`, pure and
// tested) and its controls.

import { useDeferredValue, useMemo, useState } from 'react'
import { DocList, orgNameMap } from './DocList'
import type { Core, DocRow } from './contracts'
import { useDocumentTitle } from './PageFurniture'
import { docInOrg, docNodeRoles, docOrgs, orgClosure } from './rollup'
import type { VocabIndex } from './vocab'
import { buildVocabIndex, subtree } from './vocab'
import { YearFilterControl } from './YearFilterControl'
import type { YearRange } from './yearFilter'
import { filterByYear, fullYearRange, yearBounds } from './yearFilter'

export interface DocFilters {
  /** search in titles and author names */
  q: string
  /** source channel of the anchor record (`ch`) */
  channel: string
  /** the providers' document type (`ty`) */
  ty: string
  /** the annotation's document kind (`dk`) */
  dk: string
  /** organisation id: the organisation or one of its units */
  org: string
  /** documents with no organisation recorded */
  noOrg: boolean
  /** catalogue node id: the node or anything under it */
  node: string
  /** with a node: some role on one node of the subtree at least this strong (0 = any role) */
  minStrength: number
  /** with a node: a named derivative (variant model) of a subtree node matches too (opt-in) */
  includeVariants: boolean
  /** documents with a model at strength 1 or more */
  hasModels: boolean
  /** documents whose annotation flagged some rejected candidates */
  hasFlags: boolean
}

export const EMPTY_FILTERS: DocFilters = {
  q: '',
  channel: '',
  ty: '',
  dk: '',
  org: '',
  noOrg: false,
  node: '',
  minStrength: 0,
  includeVariants: false,
  hasModels: false,
  hasFlags: false,
}

/** Distinct values of one column, with counts, for the select options. */
function facet(docs: readonly DocRow[], pick: (d: DocRow) => string | null): [string, number][] {
  const counts = new Map<string, number>()
  for (const d of docs) {
    const v = pick(d)
    if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])
}

/** Documents per organisation, each counted once for its organisations and all their ancestors. */
function orgFacet(docs: readonly DocRow[], closure: (org: string) => readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const d of docs) {
    const seen = new Set<string>()
    for (const o of docOrgs(d)) for (const a of closure(o)) seen.add(a)
    for (const a of seen) counts.set(a, (counts.get(a) ?? 0) + 1)
  }
  return counts
}

/** Precomputed per-row search text, lower-cased once rather than on every keystroke. */
const haystackMemo = new WeakMap<DocRow, string>()
function haystack(d: DocRow): string {
  let h = haystackMemo.get(d)
  if (h === undefined) {
    h = `${d.t}\n${d.a.join('\n')}`.toLowerCase()
    haystackMemo.set(d, h)
  }
  return h
}

/** The filter, pure. The model filter counts catalogue rows only, as every aggregate does; with
 *  `includeVariants` a named derivative of a subtree node (a variant row) matches too. With
 *  `minStrength` the role must be that strong on ONE node of the subtree. */
export function filterDocs(
  docs: readonly DocRow[],
  f: DocFilters,
  vocab: VocabIndex,
  closure: (org: string) => readonly string[],
): DocRow[] {
  const q = f.q.trim().toLowerCase()
  const nodeSet = f.node && vocab.byId.has(f.node) ? subtree(vocab, f.node) : null
  return docs.filter((d) => {
    if (f.channel && d.ch !== f.channel) return false
    if (f.ty && d.ty !== f.ty) return false
    if (f.dk && d.dk !== f.dk) return false
    if (f.noOrg && docOrgs(d).length > 0) return false
    if (f.org && !docInOrg(d, f.org, closure)) return false
    if (f.hasModels && Object.keys(d.r).length === 0) return false
    if (f.hasFlags && d.fl === 0) return false
    if (q && !haystack(d).includes(q)) return false
    if (nodeSet) {
      let ok = false
      for (const [node, roles] of docNodeRoles(d, { includeVariants: f.includeVariants })) {
        if (!nodeSet.has(node)) continue
        if (f.minStrength <= 1 || Object.values(roles).some((s) => s >= f.minStrength)) {
          ok = true
          break
        }
      }
      if (!ok) return false
    }
    return true
  })
}

export function DocsPage({
  core,
  docs,
  yearRange,
  onYearRangeChange,
}: {
  core: Core
  docs: DocRow[]
  yearRange?: YearRange | null
  onYearRangeChange?: (next: YearRange) => void
}) {
  useDocumentTitle('Documents')
  const [f, setF] = useState<DocFilters>(EMPTY_FILTERS)
  const [localYear, setLocalYear] = useState<YearRange | null>(null)
  const set = <K extends keyof DocFilters>(key: K, value: DocFilters[K]) =>
    setF((prev) => ({ ...prev, [key]: value }))

  const bounds = useMemo(() => yearBounds(docs), [docs])
  const activeYear = yearRange !== undefined ? yearRange : localYear
  const deferredYear = useDeferredValue(activeYear)
  const deferredFilters = useDeferredValue(f)
  const setYear = (next: YearRange) => {
    if (onYearRangeChange) onYearRangeChange(next)
    else setLocalYear(next)
  }
  const yearDocs = useMemo(() => filterByYear(docs, deferredYear, bounds), [docs, deferredYear, bounds])

  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const orgName = useMemo(() => orgNameMap(core), [core])
  const closure = useMemo(() => orgClosure(core), [core])

  const channels = useMemo(() => facet(docs, (d) => d.ch), [docs])
  const docTypes = useMemo(() => facet(docs, (d) => d.ty), [docs])
  const docKinds = useMemo(() => facet(docs, (d) => d.dk), [docs])
  const orgCounts = useMemo(() => orgFacet(docs, closure), [docs, closure])
  const nNoOrg = useMemo(() => docs.filter((d) => docOrgs(d).length === 0).length, [docs])

  // Autocomplete candidates, capped: a datalist with thousands of options is slow to open and
  // useless to read.
  const nodeOptions = useMemo(() => {
    const q = f.node.trim().toLowerCase()
    const all = vocab.sorted
    const hits = q ? all.filter((n) => n.id.includes(q) || n.name.toLowerCase().includes(q)) : all
    return hits.slice(0, 60)
  }, [f.node, vocab])
  const orgOptions = useMemo(() => {
    const q = f.org.trim().toLowerCase()
    return [...orgCounts.entries()]
      .filter(([id]) => !q || id.includes(q) || (orgName.get(id) ?? '').toLowerCase().includes(q))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 60)
  }, [f.org, orgCounts, orgName])

  // A half-typed organisation id does not filter (the line below the controls says it is not an id),
  // as a half-typed model id does not: an empty list while typing reads as "no such documents".
  const filtered = useMemo(
    () => filterDocs(yearDocs, { ...deferredFilters, org: core.orgs[deferredFilters.org] ? deferredFilters.org : '' }, vocab, closure),
    [yearDocs, deferredFilters, vocab, closure, core],
  )

  const selected = f.node ? vocab.byId.get(f.node) : undefined
  const selectedOrg = f.org ? core.orgs[f.org] : undefined

  return (
    <div className="docspage">
      <h1 className="sr-only">Documents</h1>
      <p className="vintro">
        All {docs.length.toLocaleString()} documents in release {core.release.id}, with dates, sources,
        organisations, and annotated models. Labels are LLM-generated and have not been individually
        verified.
      </p>
      <form className="filters" role="search" onSubmit={(e) => e.preventDefault()}>
        <input
          className="fx grow"
          type="search"
          aria-label="search titles and authors"
          placeholder="search titles and authors"
          value={f.q}
          onChange={(e) => set('q', e.target.value)}
        />
        <select className="fx" aria-label="source channel" value={f.channel} onChange={(e) => set('channel', e.target.value)}>
          <option value="">all channels</option>
          {channels.map(([c, n]) => (
            <option key={c} value={c}>
              {c} ({n.toLocaleString()})
            </option>
          ))}
        </select>
        <select className="fx" aria-label="document type" value={f.ty} onChange={(e) => set('ty', e.target.value)}>
          <option value="">all document types</option>
          {docTypes.map(([t, n]) => (
            <option key={t} value={t}>
              {t} ({n.toLocaleString()})
            </option>
          ))}
        </select>
        <select className="fx" aria-label="document kind" value={f.dk} onChange={(e) => set('dk', e.target.value)}>
          <option value="">all document kinds</option>
          {docKinds.map(([k, n]) => (
            <option key={k} value={k}>
              {k} ({n.toLocaleString()})
            </option>
          ))}
        </select>
        <input
          className="fx"
          list="org-ids"
          aria-label="organisation id"
          placeholder="organisation…"
          value={f.org}
          onChange={(e) => set('org', e.target.value)}
        />
        <datalist id="org-ids">
          {orgOptions.map(([id, n]) => (
            <option key={id} value={id}>
              {orgName.get(id) ?? id} ({n.toLocaleString()})
            </option>
          ))}
        </datalist>
        <label className="tg">
          <input type="checkbox" checked={f.noOrg} onChange={(e) => set('noOrg', e.target.checked)} />
          no organisation recorded ({nNoOrg.toLocaleString()})
        </label>
        <input
          className="fx"
          list="vocab-nodes"
          aria-label="model id"
          placeholder="model…"
          value={f.node}
          onChange={(e) => set('node', e.target.value)}
        />
        <datalist id="vocab-nodes">
          {nodeOptions.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} · {n.kind}
            </option>
          ))}
        </datalist>
        <label className="tg" title="a named derivative (fine-tune, size variant) of the model matches too">
          <input
            type="checkbox"
            checked={f.includeVariants}
            onChange={(e) => set('includeVariants', e.target.checked)}
          />
          include variant models
        </label>
        <select
          className="fx"
          aria-label="minimum role strength on the model"
          value={f.minStrength}
          onChange={(e) => set('minStrength', Number(e.target.value))}
          title="applies to the model filter"
        >
          <option value={0}>any strength</option>
          {[2, 3, 4].map((s) => (
            <option key={s} value={s}>
              a role ≥ {s}
            </option>
          ))}
        </select>
        <label className="tg">
          <input type="checkbox" checked={f.hasModels} onChange={(e) => set('hasModels', e.target.checked)} />
          has model roles
        </label>
        <label className="tg">
          <input type="checkbox" checked={f.hasFlags} onChange={(e) => set('hasFlags', e.target.checked)} />
          has flagged candidates
        </label>
        <YearFilterControl bounds={bounds} range={activeYear} onChange={setYear} />
        <button
          className="chip freset"
          type="button"
          onClick={() => {
            setF(EMPTY_FILTERS)
            if (bounds) setYear(fullYearRange(bounds))
          }}
        >
          reset
        </button>
      </form>

      <div className="fstat" data-matching={filtered.length}>
        {filtered.length.toLocaleString()} of {docs.length.toLocaleString()} documents match
        {selected ? (
          <span className="nodesel">
            {' '}
            · model <b>{selected.name}</b> ({selected.kind}, with everything below it
            {f.includeVariants ? ', variant models included' : ''})
            {selected.gloss ? <span className="muted"> — {selected.gloss}</span> : null}
          </span>
        ) : f.node ? (
          <span className="warn"> · no catalogue model with id “{f.node}”</span>
        ) : null}
        {selectedOrg ? (
          <span className="nodesel">
            {' '}
            · organisation <b>{selectedOrg.name}</b> and its units
          </span>
        ) : f.org ? (
          <span className="warn"> · no organisation with id “{f.org}”</span>
        ) : null}
      </div>

      <DocList rows={filtered} vocab={vocab} orgName={orgName} empty="No documents match these filters." />
    </div>
  )
}
