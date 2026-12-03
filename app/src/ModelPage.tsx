// `#/model/:node_id` — the node-generic entity page (DESIGN §3 page 4).
//
// ONE page serves families, groups and models. The catalogue is a tree and the corpus talks about
// every level of it — "Llama" as a lineage, "Llama 3" as a release series, "llama-3.1-8b" as a
// checkpoint — so the page is written once against a subtree and reads the node's kind only for the
// header chip. Everything below the header is a rollup of the node plus every descendant
// (`subtreeRollup.ts`), catalogue rows only (`rollup.COUNTING_RULE`): a document that names only a
// derivative of the node (a `variant_models` row) is not counted, and one line under the role bars
// says how many such documents there are.
//
// The one thing this page must not do is imply precision the data lacks — dates especially. See
// `partialDate.ts` for what "2024" and a year-only publication date each mean, and `Timeline.tsx`
// for how the three certainty levels are kept in separate bands.
//
// Hooks for automated checks: the root carries `data-node` and `data-total` (documents of the
// subtree); each role bar `data-role` and `data-count`.

import { useMemo, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { DocList, KindChip, orgNameMap } from './DocList'
import { NotFound } from './NotFound'
import { useDocumentTitle } from './PageFurniture'
import { Timeline } from './Timeline'
import type { Core, DocRow, Docs, VocabNode } from './contracts'
import type { Role } from './palette'
import { ROLE_ABBR, roleCellStyle, roleLegendTooltip } from './palette'
import { granularityNote, parsePartialDate } from './partialDate'
import { COUNTING_RULE, docsTouchingNodes } from './rollup'
import type { BranchDate, RoleDistribution } from './subtreeRollup'
import { branchCounts, buildTimelineModel, derivativeOnlyDocs, roleDistribution } from './subtreeRollup'
import { ancestry, buildVocabIndex, nodeLabel, subtree } from './vocab'
import './model.css'

/** The doc-list filter. Both predicates must hold on the SAME subtree node — that is
 *  `rollup.docsTouchingNodes`' contract, and it is the difference between "a doc that used some
 *  Llama at strength 4" and "a doc that used one Llama and mentioned another strongly". */
export function filterSubtreeDocs(
  docs: readonly DocRow[],
  nodes: ReadonlySet<string>,
  role: Role | '',
  minStrength: number,
): DocRow[] {
  if (role === '' && minStrength === 0) return docs as DocRow[]
  return docsTouchingNodes(docs, nodes, {
    role: role === '' ? undefined : role,
    minStrength,
  })
}

export function ModelPage({ core, docs, id }: { core: Core; docs: Docs; id: string }) {
  const [role, setRole] = useState<Role | ''>('')
  const [minStrength, setMinStrength] = useState(0)

  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const node = vocab.byId.get(id)
  // Hooks run for a missing node too (they must — the not-found return is below them); an unknown id
  // gives a one-element subtree and empty rollups, which cost nothing.
  const nodes = useMemo(() => (node ? subtree(vocab, id) : new Set<string>()), [vocab, id, node])
  const subtreeDocs = useMemo(() => docsTouchingNodes(docs, nodes), [docs, nodes])
  const derivativeOnly = useMemo(() => derivativeOnlyDocs(docs, nodes), [docs, nodes])
  const dist = useMemo(() => roleDistribution(subtreeDocs, nodes), [subtreeDocs, nodes])
  const timeline = useMemo(
    () => buildTimelineModel(subtreeDocs, nodes, vocab),
    [subtreeDocs, nodes, vocab],
  )
  const children = useMemo(
    () => (node ? branchCounts(subtreeDocs, vocab, id) : []),
    [subtreeDocs, vocab, id, node],
  )
  const orgName = useMemo(() => orgNameMap(core), [core])
  const filtered = useMemo(
    () => filterSubtreeDocs(subtreeDocs, nodes, role, minStrength),
    [subtreeDocs, nodes, role, minStrength],
  )

  useDocumentTitle(node ? node.name : 'Not found')

  if (!node) {
    return (
      <NotFound
        what={`There is no model with id “${id}” in the catalogue.`}
        detail={`Models catalogue ${core.release.taxonomies.models} has ${Object.keys(core.vocab).length.toLocaleString()} entries (models, families and groups).`}
        back={{ href: '#/', label: 'Models' }}
      />
    )
  }

  const firstRelease = timeline?.markers.find((m) => m.kind === 'released')

  return (
    <div className="modelpage" data-node={node.id} data-total={subtreeDocs.length}>
      <Header
        core={core}
        vocab={vocab}
        node={node}
        nodes={nodes}
        firstRelease={
          node.released || !firstRelease
            ? null
            : { label: firstRelease.label, text: firstRelease.date.text }
        }
      />

      {children.length > 0 ? (
        <section>
          <h2>Children</h2>
          <div className="mkids">
            {children.map((c) => (
              <a className="mkid" key={c.child} href={`#/model/${encodeURIComponent(c.child)}`}>
                {c.label}
                <KindChip vocab={vocab} id={c.child} small />
                <ChildDate date={c.date} />
                <b title="documents about this child or anything under it">
                  {c.docs.toLocaleString()}
                </b>
              </a>
            ))}
          </div>
          <p className="mnote muted">
            Ordered by the earliest date anywhere in each child’s subtree — a release date where the
            catalogue has one, otherwise an announcement, otherwise (in italics) the earliest
            document about it, which dates the corpus rather than the model. Document counts are
            per child subtree and a document that compares two children counts in both, so they need
            not sum to the {subtreeDocs.length.toLocaleString()} above.
          </p>
        </section>
      ) : null}

      <section>
        <h2>Roles</h2>
        <p className="mstats">
          <b>{subtreeDocs.length.toLocaleString()}</b> document{subtreeDocs.length === 1 ? '' : 's'}{' '}
          {nodes.size > 1 ? 'about this model or one below it' : 'about this model'}
        </p>
        <RoleBars dist={dist} total={subtreeDocs.length} />
        <DerivativeNote n={derivativeOnly} below={nodes.size > 1} />
        {/* The counting rule follows the bars it explains (the short line above them says what they count). */}
        <p className="mnote muted">{COUNTING_RULE}</p>
      </section>

      <section>
        <h2>Timeline</h2>
        {timeline ? (
          <Timeline model={timeline} />
        ) : (
          <p className="muted">
            Nothing datable: no document of this subtree has a publication date and no catalogue entry
            in it carries a release or announcement date.
          </p>
        )}
      </section>

      <section>
        <h2>Documents</h2>
        <div className="filters">
          <select
            className="fx"
            aria-label="role"
            value={role}
            onChange={(e) => setRole(e.target.value === '' ? '' : (e.target.value as Role))}
          >
            <option value="">any role ({subtreeDocs.length.toLocaleString()})</option>
            {dist.rows.map((r) => (
              <option key={r.role} value={r.role} disabled={r.docs === 0}>
                {r.role} ({r.docs.toLocaleString()})
              </option>
            ))}
          </select>
          <select
            className="fx"
            value={minStrength}
            onChange={(e) => setMinStrength(Number(e.target.value))}
            aria-label="minimum strength"
            title="minimum strength of the role, on the same subtree node"
          >
            <option value={0}>any strength</option>
            {[1, 2, 3, 4].map((s) => (
              <option key={s} value={s}>
                strength ≥ {s}
              </option>
            ))}
          </select>
          {role !== '' || minStrength > 0 ? (
            <button
              className="chip"
              type="button"
              onClick={() => {
                setRole('')
                setMinStrength(0)
              }}
            >
              reset
            </button>
          ) : null}
          <span className="fstat">
            {filtered.length.toLocaleString()} of {subtreeDocs.length.toLocaleString()} documents
          </span>
        </div>
        <DocList
          rows={filtered}
          vocab={vocab}
          orgName={orgName}
          height="short"
          empty="No document of this subtree gives that role at that strength."
        />
      </section>
    </div>
  )
}

/** The documents the counting rule leaves out: they name a derivative of this model (or of one below
 *  it) and none of the models themselves. `data-derivative-only` is the hook for automated checks. */
export function DerivativeNote({ n, below }: { n: number; below: boolean }) {
  if (n === 0) return null
  return (
    <p className="mnote muted" data-derivative-only={n}>
      {n.toLocaleString('en')} further document{n === 1 ? '' : 's'} name{n === 1 ? 's' : ''} a derivative (a
      fine-tune or a size variant){' '}
      {below
        ? 'of this model or of one below it without naming any of these models directly'
        : 'without naming the model itself'}
      ; {n === 1 ? 'it is' : 'they are'} not counted here.
    </p>
  )
}

function Header({
  core,
  vocab,
  node,
  nodes,
  firstRelease,
}: {
  core: Core
  vocab: ReturnType<typeof buildVocabIndex>
  node: VocabNode
  nodes: ReadonlySet<string>
  /** shown only when the node itself has no release date — a family's date is its members' */
  firstRelease: { label: string; text: string } | null
}) {
  const path = ancestry(vocab, node.id)
  const crumbs = path.slice(0, -1)
  const makers = makersOf(vocab, node)
  return (
    <header className="mhead">
      {crumbs.length > 0 ? (
        <nav className="mcrumbs" aria-label="Place in the catalogue">
          {crumbs.map((n) => (
            <span key={n.id}>
              <a href={`#/model/${encodeURIComponent(n.id)}`}>{nodeLabel(vocab, n.id)}</a>
              <span className="muted"> / </span>
            </span>
          ))}
        </nav>
      ) : null}
      <h1>
        {nodeLabel(vocab, node.id)}
        <span className="kindchip">{node.level ? `${node.kind} · ${node.level}` : node.kind}</span>
        <span className="mid">{node.id}</span>
      </h1>
      {node.gloss ? <p className="mgloss">{node.gloss}</p> : null}
      <div className="mfacts">
        <Fact label="maker">
          {makers.names.length === 0 ? (
            <span className="muted">not recorded</span>
          ) : (
            <>
              {makers.names.map((m, i) => (
                <span key={m}>
                  {i > 0 ? ', ' : null}
                  <OrgLink core={core} id={m} />
                </span>
              ))}
              {makers.from ? (
                <span className="muted"> (from {nodeLabel(vocab, makers.from)})</span>
              ) : null}
            </>
          )}
        </Fact>
        {node.lab ? (
          <Fact label="lab">
            <OrgLink core={core} id={node.lab} />
          </Fact>
        ) : null}
        <Fact label="released">
          <LifecycleDate raw={node.released} />
        </Fact>
        <Fact label="announced">
          <LifecycleDate raw={node.announced} />
        </Fact>
        {firstRelease ? (
          <Fact label="first release below">
            {firstRelease.text} <span className="muted">({firstRelease.label})</span>
          </Fact>
        ) : null}
        <Fact label="params">
          {node.params_total_m === null ? (
            <span className="muted">—</span>
          ) : (
            formatParams(node.params_total_m)
          )}
        </Fact>
        <Fact label="subtree">
          {nodes.size.toLocaleString()} node{nodes.size === 1 ? '' : 's'}
        </Fact>
      </div>
    </header>
  )
}

/** The date a child chip is sorted by, shown so the ordering is legible rather than mysterious.
 *  A corpus-derived fallback is italic and says so in the tooltip: it is not a release date and must
 *  not be read as one. */
function ChildDate({ date }: { date: BranchDate | null }) {
  if (!date) return <span className="mkdate muted">no date</span>
  const title =
    date.source === 'doc'
      ? `no lifecycle date in this subtree — earliest document about it (${date.from})`
      : `earliest ${date.source} in this subtree (${date.from})`
  return (
    <span className={date.source === 'doc' ? 'mkdate fromdoc' : 'mkdate'} title={title}>
      {date.text}
    </span>
  )
}

/** An organisation of the catalogue (maker or lab) as a link to its page. */
function OrgLink({ core, id }: { core: Core; id: string }) {
  const org = core.orgs[id]
  return <a href={`#/org/${encodeURIComponent(id)}`}>{org?.name ?? id}</a>
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="mfact">
      <b>{label}</b>
      {children}
    </span>
  )
}

/** A lifecycle date exactly as the vocabulary stores it, plus what granularity it actually has.
 *  "2024" is not January 2024 and must not be rendered as a day (contracts.ts, DESIGN §1). */
function LifecycleDate({ raw }: { raw: string | null }) {
  if (!raw) return <span className="muted">—</span>
  const parsed = parsePartialDate(raw)
  if (!parsed) {
    // Loud rather than silent: the export copies these strings through verbatim, so an unparseable
    // one means the vocabulary's date format moved.
    return <span className="warn">{raw} (unparseable)</span>
  }
  const note = granularityNote(parsed)
  return (
    <>
      {parsed.text}
      {note ? <span className="muted"> ({note})</span> : null}
    </>
  )
}

/** Makers of the node, falling back to the nearest ancestor that records any.
 *
 *  The catalogue leaves `maker` empty on many groups (a release series inherits it from its family) but
 *  a page that shows nothing there reads as "unknown maker", which is a different and wrong claim.
 *  The fallback is labelled with the node it came from so the two are never confused. */
function makersOf(
  vocab: ReturnType<typeof buildVocabIndex>,
  node: VocabNode,
): { names: string[]; from: string | null } {
  if (node.maker.length > 0) return { names: node.maker, from: null }
  const path = ancestry(vocab, node.id)
  for (let i = path.length - 2; i >= 0; i--) {
    if (path[i].maker.length > 0) return { names: path[i].maker, from: path[i].id }
  }
  return { names: [], from: null }
}

/** `params_total_m` is a count of millions of parameters. Billions past 1,000 because that is how
 *  every model card writes it. */
export function formatParams(millions: number): string {
  if (millions >= 1000) {
    const b = millions / 1000
    return `${b >= 100 ? b.toFixed(0) : b.toFixed(1)}B`
  }
  return `${millions >= 10 ? millions.toFixed(0) : millions.toFixed(1)}M`
}

/** Role distribution: one bar per role, split by the doc's strongest strength for that role over the
 *  subtree. Bars share a scale (the busiest role is full width) so the shape of the corpus's
 *  engagement with this lineage is readable at a glance — a family that is mostly `cited_work` looks
 *  nothing like one that is mostly `built_on`. */
function RoleBars({ dist, total }: { dist: RoleDistribution; total: number }) {
  const max = dist.rows.reduce((m, r) => Math.max(m, r.docs), 0)
  if (max === 0) {
    return (
      <p className="muted">
        No document of this release gives this model, or one below it, a role
        {total > 0 ? '' : ' — it has no documents'}.
      </p>
    )
  }
  return (
    <div className="rolebars">
      {dist.rows.map((r) => (
        <div className={r.docs === 0 ? 'rbar empty' : 'rbar'} key={r.role} data-role={r.role} data-count={r.docs}>
          <span className="rbname" title={roleLegendTooltip(r.role)}>
            {r.role}
            <span className="rbcode">{ROLE_ABBR[r.role]}</span>
          </span>
          <span className="rbtrack">
            {r.byStrength.map((n, i) =>
              n === 0 ? null : (
                <span
                  key={i}
                  className="rbseg paint"
                  style={{ width: `${(n / max) * 100}%`, ...(roleCellStyle(r.role, i + 1) as CSSProperties) }}
                  title={`${r.role} strength ${i + 1}/4 — ${n.toLocaleString()} documents`}
                >
                  {(n / max) * 100 > 7 ? i + 1 : ''}
                </span>
              ),
            )}
          </span>
          <span className="rbn">{r.docs.toLocaleString()}</span>
        </div>
      ))}
      <p className="mnote muted">
        Segments are strengths 1–4 (the stronger, the further the shade from the page colour), counted
        at the document’s strongest strength for that role anywhere in the subtree. A document appears
        in every role it gives.
      </p>
    </div>
  )
}

