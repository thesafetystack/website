// The corpus row list. Six surfaces render a list of documents — the documents page, the matrix cell
// drawer, the model page, the organisation and person pages, and the spot-check sampler — so the row
// markup, the windowing and the microbadge logic live here once. Callers bring their own filtering.
//
// Windowed: only the rows in view (plus an overscan) are in the DOM, so a list of all 43,826
// documents costs what a list of forty does. The status line says which rows are on screen of how
// many; `data-total`, `data-first` and `data-last` on the list box are hooks for automated checks.

import { useEffect, useState } from 'react'
import { RoleBadge } from './RoleBadge'
import type { Core, DocRow, OrgBasis } from './contracts'
import { ROLE_BY_CODE, roleRank, roleTooltip } from './palette'
import type { Role } from './palette'
import { docOrgs } from './rollup'
import { useWindow } from './useWindow'
import type { VocabIndex } from './vocab'
import { nodeLabel } from './vocab'

export const DOC_ROW_HEIGHT = 62
/** Row height below 760px, where the title wraps to two lines and the meta line wraps onto up to
 *  six 24px lines (authors; date, channel, organisation and count, which can take two; the five
 *  badges two to a line). Still one fixed height, so the windowing stays the plain arithmetic of
 *  `useWindow`; short rows keep some empty space at the bottom. */
export const DOC_ROW_HEIGHT_PHONE = 208
const PHONE_QUERY = '(max-width: 759px)'

/** The row height for the current viewport, following the phone breakpoint as it changes. Desktop
 *  outside a browser (the render tests). */
function useRowHeight(): number {
  const [phone, setPhone] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia?.(PHONE_QUERY)
    if (!mq) return
    const sync = () => setPhone(mq.matches)
    sync()
    mq.addEventListener?.('change', sync)
    return () => mq.removeEventListener?.('change', sync)
  }, [])
  return phone ? DOC_ROW_HEIGHT_PHONE : DOC_ROW_HEIGHT
}
const BADGE_NODES = 5 // top-precedence nodes shown per row (DESIGN §2: microbadges, not a table)

/** Slug the doc page and the row list use for "no organisation recorded". `OrgPage` treats it as a
 *  first-class slug rather than a not-found: it is the largest single group of the corpus. */
export const UNATTRIBUTED_ORG_SLUG = 'unattributed'

/** Organisation id → display name, for every organisation core.json carries. */
export function orgNameMap(core: Pick<Core, 'orgs'>): Map<string, string> {
  return new Map(Object.entries(core.orgs).map(([id, o]) => [id, o.name]))
}

/** Author names as links to their person page. The name is the whole key — there is no author id —
 *  so it is URL-encoded and `PersonPage` decodes it back to the exact string it filters on. */
export function AuthorLinks({
  names,
  extra = 0,
  empty = 'no authors',
}: {
  names: readonly string[]
  extra?: number
  empty?: string
}) {
  if (names.length === 0) return <span className="muted">{empty}</span>
  return (
    <>
      {names.map((n, i) => (
        <span key={`${n}-${i}`}>
          {i > 0 ? ', ' : null}
          <a className="authlink" href={`#/person/${encodeURIComponent(n)}`}>
            {n}
          </a>
        </span>
      ))}
      {extra > 0 ? <span className="muted"> +{extra}</span> : null}
    </>
  )
}

/** The organisation chip, linked. `null` is "no organisation recorded" — a real destination, not a
 *  dead chip.
 *
 *  `basis` and `surface` are the doc page's business: an affiliation chip carries the affiliation
 *  string as written that names the organisation, a channel chip says how the document arrived. Row
 *  lists pass neither and get the plain chip. */
export function OrgChip({
  org,
  orgName,
  basis,
  surface,
}: {
  org: string | null
  orgName: ReadonlyMap<string, string>
  basis?: OrgBasis
  surface?: string
}) {
  const slug = org ?? UNATTRIBUTED_ORG_SLUG
  const title =
    basis === 'affiliation'
      ? `Named in the byline affiliations of the document${surface ? `:\n\n“${surface}”` : '.'}`
      : basis === 'channel'
        ? 'Published on the organisation’s own blog or card page. Says nothing about the authors.'
        : undefined
  return (
    <a
      className={basis ? `chipsm org basis-${basis}` : 'chipsm org'}
      href={`#/org/${encodeURIComponent(slug)}`}
      title={title}
    >
      {org ? (orgName.get(org) ?? org) : 'no organisation recorded'}
    </a>
  )
}

/** A catalogue node rendered as a link to its model page. An id the catalogue does not contain
 *  renders as plain text rather than a dead link. */
export function NodeLink({
  vocab,
  id,
  className,
}: {
  vocab: VocabIndex
  id: string
  className?: string
}) {
  const node = vocab.byId.get(id)
  const label = nodeLabel(vocab, id)
  if (!node) return <span className={className}>{label}</span>
  return (
    <a className={className} href={`#/model/${encodeURIComponent(id)}`} title={node.gloss ?? undefined}>
      {label}
    </a>
  )
}

/** The node's place in the vocabulary tree — its `level` when the node is a group ("line",
 *  "series", "generation"), its `kind` otherwise ("family", "model").
 *
 *  Shown wherever a list of nodes appears, not only on the model page header: a children row of
 *  seven chips where three are series and four are models is unreadable without it, and the level is
 *  the thing that tells a reviewer why two chips at the same indent are not comparable. Renders
 *  nothing for an id the vocabulary does not contain — the caller's own label already shows the raw
 *  id in that case. */
export function KindChip({
  vocab,
  id,
  small = false,
}: {
  vocab: VocabIndex
  id: string
  small?: boolean
}) {
  const node = vocab.byId.get(id)
  if (!node) return null
  const level = node.level ?? node.kind
  return (
    <span
      className={small ? 'kindchip sm' : 'kindchip'}
      title={node.level ? `${node.kind} · ${node.level}` : node.kind}
    >
      {level}
    </span>
  )
}

/** Which secondary fields a row shows. Every list wants the title; the rest depend on what the
 *  surrounding page has already told the reader — an org page repeating the org on every row is
 *  noise, and so is a model page repeating the same node badge 400 times. */
export interface DocListColumns {
  authors?: boolean
  date?: boolean
  channel?: boolean
  org?: boolean
  badges?: boolean
  modelCount?: boolean
}

const ALL_COLUMNS: Required<DocListColumns> = {
  authors: true,
  date: true,
  channel: true,
  org: true,
  badges: true,
  modelCount: true,
}

/** The nodes of one doc that carry roles, ordered by role precedence then strength — the row's
 *  microbadge order. Computed only for rendered rows. */
export function topNodes(doc: DocRow, limit: number): { node: string; role: Role; strength: number }[] {
  const out: { node: string; role: Role; strength: number }[] = []
  for (const [node, packed] of Object.entries(doc.r)) {
    let best: { role: Role; strength: number } | null = null
    for (const [code, strength] of Object.entries(packed)) {
      const role = ROLE_BY_CODE[code]
      if (!role) continue
      if (!best || roleRank(role) < roleRank(best.role)) best = { role, strength }
    }
    if (best) out.push({ node, role: best.role, strength: best.strength })
  }
  out.sort((a, b) => roleRank(a.role) - roleRank(b.role) || b.strength - a.strength)
  return out.slice(0, limit)
}

/** How tall the scroll box is. The five surfaces genuinely differ — a full page of docs owns the
 *  viewport, a drawer fills its flex parent, a section inside a longer page must not — so this is a
 *  named mode rather than each caller inventing a class in its own stylesheet. Declared in
 *  `styles.css` next to `.listbox`. */
export type DocListHeight = 'viewport' | 'short' | 'fill' | 'capped'

export function DocList({
  rows,
  vocab,
  orgName,
  columns,
  onRowClick,
  height = 'viewport',
  empty = 'No documents match.',
}: {
  rows: readonly DocRow[]
  vocab: VocabIndex
  orgName: ReadonlyMap<string, string>
  columns?: DocListColumns
  /** When given, the title is a button calling this instead of a link to `#/doc/:id`. The drawer
   *  wants that; every page-level list wants the link, which is why the link is the default. */
  onRowClick?: (doc: DocRow) => void
  height?: DocListHeight
  empty?: string
}) {
  const cols = { ...ALL_COLUMNS, ...columns }
  const rowHeight = useRowHeight()
  const { ref, range, scrollToTop } = useWindow(rows.length, rowHeight)
  // Staying at row 4,000 of a list that now has 12 rows shows an empty viewport, which reads as
  // "no results". Keyed on the array identity: callers pass a fresh array when the filter changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberately keyed on the result set
  useEffect(scrollToTop, [rows])
  const start = Math.min(range.start, rows.length)
  const end = Math.min(range.end, rows.length)
  const visible = rows.slice(start, end)

  return (
    <>
      {rows.length > 0 ? (
        <p className="listcount muted">
          {end - start < rows.length
            ? `Showing ${(start + 1).toLocaleString()}–${end.toLocaleString()} of ${rows.length.toLocaleString()} documents (scroll for more)`
            : `${rows.length.toLocaleString()} document${rows.length === 1 ? '' : 's'}`}
        </p>
      ) : null}
    <div
      className={`listbox h-${height}`}
      ref={ref}
      data-total={rows.length}
      data-first={rows.length > 0 ? start : undefined}
      data-last={rows.length > 0 ? end - 1 : undefined}
    >
      {rows.length === 0 ? (
        <div className="emptynote muted">{empty}</div>
      ) : (
        <div style={{ height: rows.length * rowHeight, position: 'relative' }}>
          <div style={{ position: 'absolute', top: start * rowHeight, left: 0, right: 0 }}>
            {visible.map((d) => (
              <DocRowView
                key={d.id}
                doc={d}
                height={rowHeight}
                vocab={vocab}
                orgName={orgName}
                cols={cols}
                onRowClick={onRowClick}
              />
            ))}
          </div>
        </div>
      )}
    </div>
    </>
  )
}

function DocRowView({
  doc,
  height,
  vocab,
  orgName,
  cols,
  onRowClick,
}: {
  doc: DocRow
  height: number
  vocab: VocabIndex
  orgName: ReadonlyMap<string, string>
  cols: Required<DocListColumns>
  onRowClick?: (doc: DocRow) => void
}) {
  const badges = cols.badges ? topNodes(doc, BADGE_NODES) : []
  const orgs = docOrgs(doc)
  const nRoleNodes = Object.keys(doc.r).length
  const shownAuthors = doc.a.slice(0, 3)
  const extra = doc.an - shownAuthors.length
  const title = doc.t || <span className="muted">(untitled)</span>
  return (
    <div className="drow" style={{ height }} data-doc-row={doc.id}>
      <div className="drow1">
        {onRowClick ? (
          <button className="dtitle linkish" type="button" onClick={() => onRowClick(doc)}>
            {title}
          </button>
        ) : (
          <a className="dtitle" href={`#/doc/${encodeURIComponent(doc.id)}`}>
            {title}
          </a>
        )}
      </div>
      <div className="drow2">
        {cols.authors ? (
          <span className="dauth">
            <AuthorLinks names={shownAuthors} extra={extra} />
          </span>
        ) : null}
        {cols.date ? (
          <span className="ddate" title={doc.d && doc.d.length === 4 ? 'year only' : undefined}>
            {doc.d ?? 'undated'}
          </span>
        ) : null}
        {cols.channel ? <span className="chipsm">{doc.ch ?? '?'}</span> : null}
        {/* The FIRST organisation only — a 62px row cannot hold five chips. The "+n" is not
            decoration: without it a row for a four-organisation paper looks like a one-organisation
            paper, and the organisation filter counts it four times. The document page has all of
            them, with their basis. */}
        {cols.org && orgs.length > 0 ? (
          <>
            <OrgChip org={orgs[0]} orgName={orgName} />
            {orgs.length > 1 ? (
              <span className="muted" title={`${orgs.length} organisations — see the document page`}>
                +{orgs.length - 1}
              </span>
            ) : null}
          </>
        ) : null}
        {cols.badges ? (
          <span className="dbadges">
            {badges.map((b) => (
              <span className="nbadge" key={b.node}>
                <RoleBadge
                  role={b.role}
                  strength={b.strength}
                  title={`${nodeLabel(vocab, b.node)} (${b.node})\n${roleTooltip(b.role, b.strength)}`}
                />
                <span className="nname">{nodeLabel(vocab, b.node)}</span>
              </span>
            ))}
            {nRoleNodes > badges.length ? (
              <span className="muted">+{nRoleNodes - badges.length}</span>
            ) : null}
          </span>
        ) : null}
        {cols.modelCount ? (
          <span className="dcount" title="catalogue models the annotation gives a role (strength 1 or more)">
            {nRoleNodes} model{nRoleNodes === 1 ? '' : 's'}
          </span>
        ) : null}
      </div>
    </div>
  )
}
