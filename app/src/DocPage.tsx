// `#/doc/:id` — one document, everything the release ships about it and nothing fetched elsewhere:
// the bibliographic header with a link to the source, its organisations with the basis of each, the
// two relevance verdicts and the screen's reasoning, the model roles with the evidence quotes as
// released, the candidates the annotation rejected (with the flags that say why), variant and extra
// models, the name matcher's hits as distinct surfaces with counts, and who annotated it.
//
// TWO PRODUCERS, NEVER CONFLATED. Every span of document text on this page comes from one of two
// places, and they are not the same kind of claim:
//
//   annotation quote — the annotating model wrote it, as evidence for a role. The release ships it as
//                      written (shortened to 300 characters where it was longer).
//   matcher surface  — the name matcher found this string in the text. It cannot be invented; it can
//                      be, and often is, wrong about what the string meant.
//
// They carry different labels (`OriginChip`) so a reader never takes one for the other.
//
// Hooks for automated checks: root `data-doc-id`; each graded row `data-node`, each role badge in it
// `data-role` and `data-strength`; each evidence quote `data-quote` (a quote already shown on an
// earlier row is a back-reference with `data-quote-same`); each rejected candidate `data-zero-node`;
// variant rows `data-variant-base`; extra-model rows `data-extra`.

import { useEffect, useMemo, useState } from 'react'
import { AuthorLinks, NodeLink, OrgChip, orgNameMap } from './DocList'
import { NotFound } from './NotFound'
import { useDocumentTitle } from './PageFurniture'
import { externalLinkProps } from './embed'
import { RoleBadge, RoleBadges } from './RoleBadge'
import { TechDocSection } from './TechDocSection'
import { DataError, loadDoc } from './api'
import type { Core, DocDetail, DocMeta, Evidence, FlagKind, ModelRow, RolesDetail, SurfaceCount } from './contracts'
import { flagKind, flagNode } from './contracts'
import { FLAG_GLOSS, FLAG_LABEL, ROLE_GLOSS, isRole, maxStrength, roleRank } from './palette'
import type { RolesMap } from './palette'
import type { VocabIndex } from './vocab'
import { buildVocabIndex, nodeLabel } from './vocab'

/** The loader: fetches the bucket, then hands off. Kept separate from the view below so the view is
 *  a pure function of (core, doc) — which is what makes it renderable in a test without a DOM. */
export function DocPage({ core, id }: { core: Core; id: string }) {
  const [doc, setDoc] = useState<DocDetail | null>(null)
  const [error, setError] = useState<unknown>(null)

  useEffect(() => {
    let live = true
    setDoc(null)
    setError(null)
    loadDoc(id).then(
      (d) => live && setDoc(d),
      (e) => live && setError(e),
    )
    return () => {
      live = false
    }
  }, [id])

  // A missing document is the common failure here — a mistyped or stale id — and not a broken
  // build. api.ts classifies a 404, the SPA fallback's HTML shell and a bucket without the id alike
  // as `not-found`.
  if (error instanceof DataError && error.notFound)
    return <DocNotFound core={core} id={id} />
  if (error) return <DocError id={id} error={error} />
  if (!doc) return <div className="loading">Loading document {id}…</div>
  return <DocDetailView core={core} doc={doc} />
}

export function DocNotFound({ core, id }: { core: Core; id: string }) {
  return (
    <NotFound
      what={`There is no document with id “${id}” in this release.`}
      detail={`Release ${core.release.id} has ${core.release.documents.toLocaleString()} documents; their ids are 13 characters starting with “s”.`}
    />
  )
}

function DocError({ id, error }: { id: string; error: unknown }) {
  useDocumentTitle('Error')
  return (
    <div className="err" role="alert">
      <h1>The document could not be loaded</h1>
      <p>Document {id} could not be loaded. This is often temporary; reloading the page may help.</p>
      <details>
        <summary>Technical detail</summary>
        <code>{String(error)}</code>
      </details>
    </div>
  )
}

/** The flags of the document that name one node. */
function flagsOf(flags: readonly string[], node: string): string[] {
  return flags.filter((f) => flagNode(f) === node)
}

/** A date as precise as the release says it is: a year-inferred date is the providers' 1 January
 *  placeholder, so only its year is shown. */
export function displayDate(meta: Pick<DocMeta, 'published_date' | 'published_precision'>): string {
  if (!meta.published_date || meta.published_precision === 'unknown') return 'undated'
  if (meta.published_precision === 'year_inferred') return `${meta.published_date.slice(0, 4)} (year only)`
  return meta.published_date
}

export function DocDetailView({ core, doc }: { core: Core; doc: DocDetail }) {
  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const orgName = useMemo(() => orgNameMap(core), [core])
  const m = doc.meta
  const roles = doc.roles
  useDocumentTitle(m.title ?? `Document ${m.id}`)

  // Strongest rows first; the release order is kept among equals (Array.sort is stable).
  const graded = [...(roles.models ?? [])].sort((a, b) => maxStrength(b.roles) - maxStrength(a.roles))
  const flags = roles.flags ?? []

  // Which row is the FIRST to carry each quote, in the order the rows are rendered. The annotation
  // routinely supports several sibling nodes with one span (Gemma 3 12B and Gemma 3 27B share a
  // sentence), and repeating a 300-character quote four times buries the four different roles it is
  // used for. Later rows say "same quote as <first row>"; the role chips stay per row.
  const quoteOwner = new Map<string, string>()
  for (const row of graded)
    for (const e of row.evidence) if (e.quote && !quoteOwner.has(e.quote)) quoteOwner.set(e.quote, row.node_id)

  return (
    <article className="docpage" data-doc-id={m.id}>
      <header className="dhead">
        <a className="back" href="#/docs">
          ← all documents
        </a>
        <h1>{m.title ?? <span className="muted">(untitled)</span>}</h1>
        <div className="dauthors">
          <AuthorLinks names={m.authors} empty="no authors recorded" />
        </div>
        <div className="dmeta">
          <span>{displayDate(m)}</span>
          {m.doc_type ? (
            <span className="chipsm" title="document type as the bibliographic providers give it">
              {m.doc_type}
            </span>
          ) : null}
          <span className="chipsm" title={`source channel${m.channels.length > 1 ? `; all channels: ${m.channels.join(', ')}` : ''}`}>
            {m.channel}
          </span>
          {m.orgs.length === 0 ? (
            <OrgChip org={null} orgName={orgName} />
          ) : (
            m.orgs.map((o) => (
              <OrgChip
                key={`${o.org}-${o.basis}`}
                org={o.org}
                orgName={orgName}
                basis={o.basis}
                surface={o.surface}
              />
            ))
          )}
          {m.url ? (
            <a href={m.url} rel="noreferrer" {...externalLinkProps()}>
              source ↗
            </a>
          ) : null}
          <span className="muted">{m.id}</span>
        </div>
        {m.orgs.length > 0 ? (
          <p className="muted sub">
            Organisations: {basisNote(m.orgs.map((o) => o.basis))}
          </p>
        ) : null}
        <StandInNote core={core} roles={roles} />
      </header>

      <section>
        <h2>Relevance</h2>
        <div className="screen">
          <Verdict label="Safety Stack question" verdict={doc.screen.stack} />
          <Verdict label="Shallow Review question" verdict={doc.screen.shallow_review} />
        </div>
        {doc.screen.reasoning ? (
          <p className="screenwhy">{doc.screen.reasoning}</p>
        ) : (
          <p className="muted">No screen reasoning in the release.</p>
        )}
      </section>

      <ModelsSection roles={roles} graded={graded} vocab={vocab} quoteOwner={quoteOwner} />

      <RejectedSection roles={roles} doc={doc} vocab={vocab} />

      {(roles.variant_models ?? []).length > 0 ? (
        <section>
          <h2>Variant models</h2>
          <p className="muted sub">
            Named derivatives (fine-tunes, size variants) of a catalogue model. They are listed here and
            not counted for that model on the matrix, the model pages or the technique view.
          </p>
          <ul className="plainlist">
            {(roles.variant_models ?? []).map((v, i) => (
              <li key={`${v.base_node_id}-${i}`} data-variant-base={v.base_node_id}>
                <b>{v.names_as_written.join(', ')}</b>{' '}
                <span className="muted">
                  → <NodeLink vocab={vocab} id={v.base_node_id} />
                </span>{' '}
                <RoleBadges roles={v.roles} showStrength />
                {v.quote ? <QuoteSpan text={v.quote} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {(roles.extra_models ?? []).length > 0 ? (
        <section>
          <h2>Extra models</h2>
          <p className="muted sub">
            Models the document discusses that the catalogue does not contain; a catalogue model is
            given where exactly one resolves the name.
          </p>
          <ul className="plainlist">
            {(roles.extra_models ?? []).map((x, i) => (
              <li key={`${x.name_as_written}-${i}`} data-extra={x.name_as_written}>
                <b>{x.name_as_written}</b>
                {x.node_id ? (
                  <span className="muted">
                    {' '}
                    → <NodeLink vocab={vocab} id={x.node_id} />
                  </span>
                ) : null}{' '}
                <RoleBadges roles={x.roles} showStrength />
                {x.quote ? <QuoteSpan text={x.quote} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <TechDocSection id={m.id} />

      <MatchesSection doc={doc} vocab={vocab} />

      <AnnotationSection roles={roles} flags={flags} />
    </article>
  )
}

function basisNote(bases: readonly string[]): string {
  const parts: string[] = []
  if (bases.includes('channel')) parts.push('published on the organisation’s own blog or card page')
  if (bases.includes('affiliation')) parts.push('named in the byline affiliations (hover a chip for the affiliation as written)')
  return `${parts.join('; ')}.`
}

function Verdict({ label, verdict }: { label: string; verdict: string | null }) {
  return (
    <span className="verdictpair">
      <span className="muted">{label}</span>{' '}
      <span className={`verdict ${verdict ?? ''}`}>{verdict ?? 'not recorded'}</span>
    </span>
  )
}

function ModelsSection({
  roles,
  graded,
  vocab,
  quoteOwner,
}: {
  roles: RolesDetail
  graded: readonly ModelRow[]
  vocab: VocabIndex
  quoteOwner: ReadonlyMap<string, string>
}) {
  return (
    <section>
      <h2>
        Models <span className="muted">({graded.length} with a role at strength 1 or more)</span>
      </h2>
      {roles.models === null ? (
        <p className="notgraded">
          The model annotation failed for this document{roles.error_class ? ` (${roles.error_class})` : ''}; the
          release has no answer for it.
        </p>
      ) : graded.length === 0 ? (
        <p className="notgraded">
          {(roles.zero ?? []).length > 0
            ? 'No model has a role at strength 1 or more: the annotation rejected every candidate the name matcher found (below).'
            : 'The annotation found no catalogue model in this document.'}
        </p>
      ) : (
        <table className="rolestbl">
          <tbody>
            {graded.map((row) => (
              <ModelRowView key={row.node_id} row={row} vocab={vocab} quoteOwner={quoteOwner} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function ModelRowView({
  row,
  vocab,
  quoteOwner,
}: {
  row: ModelRow
  vocab: VocabIndex
  quoteOwner: ReadonlyMap<string, string>
}) {
  return (
    <tr data-node={row.node_id}>
      <td className="rnode">
        <NodeLink vocab={vocab} id={row.node_id} />
        <div className="muted rid">{row.node_id}</div>
        {row.matched_node_id ? (
          <div className="muted rid" title="the name matcher found the broader entry; the annotation graded this one">
            matched as <NodeLink vocab={vocab} id={row.matched_node_id} />
          </div>
        ) : null}
      </td>
      <td className="rbadges">
        <RoleBadges roles={row.roles} showStrength />
      </td>
      <td className="rev">
        {row.evidence.length > 0 ? (
          <details>
            <summary>Evidence ({row.evidence.length})</summary>
            {row.evidence.map((e, i) => (
              <div className="evq" key={i}>
                <QuoteRoles roles={e.roles} graded={row.roles} />
                <EvidenceQuote ev={e} owner={quoteOwner.get(e.quote)} node={row.node_id} vocab={vocab} />
              </div>
            ))}
          </details>
        ) : (
          <span className="muted noquote">no quote in the release</span>
        )}
        {row.note ? <div className="rnote">{row.note}</div> : null}
      </td>
    </tr>
  )
}

/** One evidence quote, or a one-line back-reference when an earlier row already showed the
 *  byte-identical quote (see `quoteOwner`). */
function EvidenceQuote({
  ev,
  owner,
  node,
  vocab,
}: {
  ev: Evidence
  owner?: string
  node: string
  vocab: VocabIndex
}) {
  if (owner && owner !== node)
    return (
      <div className="evsame" data-quote-same={owner}>
        <OriginChip origin="judge" />
        same quote as <NodeLink vocab={vocab} id={owner} /> above
      </div>
    )
  return <QuoteSpan text={ev.quote} />
}

/** A span the annotating model quoted, as the release ships it. */
function QuoteSpan({ text }: { text: string }) {
  return (
    <div className="judgeq">
      <OriginChip origin="judge" />
      <blockquote data-quote="">{text}</blockquote>
    </div>
  )
}

const ORIGIN_LABEL = { judge: 'annotation quote', matcher: 'name matcher' } as const
const ORIGIN_TITLE = {
  judge:
    'Quoted by the annotating model as evidence, as the release ships it (shortened to 300 characters where it was longer).',
  matcher:
    'Found by the name matcher, a pattern match on the document text, not by a model. It cannot invent a string; it can be wrong about what the string meant.',
} as const
type Origin = keyof typeof ORIGIN_LABEL

/** Who produced this span. The answer changes what the span is evidence OF, so it is a visible label
 *  rather than a styling convention the reader has to infer. */
function OriginChip({ origin }: { origin: Origin }) {
  return (
    <span className={`origin ${origin}`} title={ORIGIN_TITLE[origin]}>
      {ORIGIN_LABEL[origin]}
    </span>
  )
}

/** The roles ONE quote is evidence for, as chips above it, painted at the row's strength (a quote has
 *  no strength of its own: the strength is graded over the whole document). A role name the app does
 *  not know is shown verbatim rather than dropped. */
function QuoteRoles({ roles, graded }: { roles: readonly string[]; graded: RolesMap }) {
  if (roles.length === 0) return <div className="evroles muted">no role recorded for this quote</div>
  const known = roles.filter(isRole).sort((a, b) => roleRank(a) - roleRank(b))
  const unknown = roles.filter((r) => !isRole(r))
  return (
    <div className="evroles">
      {known.map((r) => {
        const strength = graded[r] ?? 0
        return (
          <RoleBadge
            key={r}
            role={r}
            strength={strength}
            title={
              `This quote is evidence for ${r} — ${ROLE_GLOSS[r]}\n` +
              (strength > 0
                ? `The row grades ${r} at ${strength}/4 over the whole document.`
                : `The row does not grade ${r} above 0 — quote and grade disagree.`)
            }
          />
        )
      })}
      {unknown.map((r) => (
        <span className="warn evunknown" key={r} title="not a role this explorer knows">
          {r}
        </span>
      ))}
    </div>
  )
}

/** A flag kind as a chip, explained in the public vocabulary's words. */
export function FlagChip({ flag }: { flag: string }) {
  const kind: FlagKind = flagKind(flag)
  return (
    <span className={`flagchip flag-${kind}`} title={`${FLAG_LABEL[kind]}: ${FLAG_GLOSS[kind]}\n${flag}`} data-flag={kind}>
      {FLAG_LABEL[kind]}
    </span>
  )
}

/** The candidates the annotation gave every role 0, with the flags naming each and what the matcher
 *  had found there. These never count anywhere; they are shown so a reader can check the rejection. */
function RejectedSection({ roles, doc, vocab }: { roles: RolesDetail; doc: DocDetail; vocab: VocabIndex }) {
  const zero = roles.zero ?? []
  if (zero.length === 0) return null
  const flags = roles.flags ?? []
  return (
    <section>
      <h2>
        Rejected candidates <span className="muted">({zero.length})</span>
      </h2>
      <p className="muted sub">
        Models the name matcher found that the annotation gave every role 0. They are not counted
        anywhere. The flags say why; a candidate without a flag is unexplained.
      </p>
      <ul className="plainlist zerolist">
        {zero.map((node, i) => {
          const own = flagsOf(flags, node)
          const hits = doc.matches?.nodes[node]
          return (
            <li key={`${node}-${i}`} data-zero-node={node}>
              <NodeLink vocab={vocab} id={node} />{' '}
              {own.length === 0 ? (
                <span className="muted">no flag</span>
              ) : (
                own.map((f, j) => <FlagChip key={`${f}-${j}`} flag={f} />)
              )}
              {hits ? <Surfaces strong={hits.strong} weak={hits.weak} /> : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** Distinct matched surfaces with their occurrence counts, strong first. */
function Surfaces({ strong, weak }: { strong: readonly SurfaceCount[]; weak: readonly SurfaceCount[] }) {
  return (
    <span className="mforms">
      {strong.map(([s, n]) => (
        <span className="sform" key={`s-${s}`}>
          {s}
          {n > 1 ? <b>×{n}</b> : null}
        </span>
      ))}
      {weak.map(([s, n]) => (
        <span className="sform weakform" key={`w-${s}`} title="weak (high-recall) match">
          {s}
          {n > 1 ? <b>×{n}</b> : null}
        </span>
      ))}
    </span>
  )
}

function MatchesSection({ doc, vocab }: { doc: DocDetail; vocab: VocabIndex }) {
  const matches = doc.matches
  if (!matches) {
    return (
      <section>
        <h2>Name matcher</h2>
        <p className="muted">No name-matcher record for this document.</p>
      </section>
    )
  }
  const nodes = Object.entries(matches.nodes)
  const ambiguous = matches.ambiguous ?? []
  return (
    <section>
      <h2>
        Name matcher <span className="muted">({nodes.length} models)</span> <OriginChip origin="matcher" />
      </h2>
      {matches.status !== 'ok' ? (
        <p className="notgraded">The name matcher’s record has status “{matches.status}”.</p>
      ) : null}
      <p className="muted sub">
        Every catalogue model whose name the matcher found in the text, with the distinct strings it
        matched and how often. Weak matches (dotted) are high-recall patterns such as a bare family name.
      </p>
      {nodes.length > 0 ? (
        <div className="mgrid">
          {nodes.map(([node, hits]) => (
            <div className="mnode" key={node}>
              <div className="mname">
                <NodeLink vocab={vocab} id={node} />
              </div>
              <Surfaces strong={hits.strong} weak={hits.weak} />
            </div>
          ))}
        </div>
      ) : null}
      {ambiguous.length > 0 ? (
        <>
          <h3 className="weakh">Ambiguous ({ambiguous.length})</h3>
          <ul className="plainlist">
            {ambiguous.map((a, i) => (
              <li key={i}>
                <b>{a.text}</b> <span className="muted">({a.match_class})</span> →{' '}
                {a.candidates.map((c) => nodeLabel(vocab, c)).join(' | ')}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  )
}

/** Said at the top of the page, not only in the annotation section: every role below comes from it. */
function StandInNote({ core, roles }: { core: Core; roles: RolesDetail }) {
  if (roles.provenance === 'pipeline') return null
  return (
    <p className="standin" data-stand-in="">
      Stand-in annotation: the model roles of this document come from{' '}
      <code>{roles.annotator ?? 'another model'}</code>
      {core.release.annotator ? (
        <>
          , not from the main annotator <code>{core.release.annotator}</code>
        </>
      ) : null}{' '}
      (provenance “{roles.provenance}”). The release marks these documents; they are not in the
      annotation-quality samples.
    </p>
  )
}

function AnnotationSection({ roles, flags }: { roles: RolesDetail; flags: readonly string[] }) {
  return (
    <section className="prov">
      <h2>Annotation</h2>
      <div className="provgrid">
        <div>
          <b>annotator</b> {roles.annotator ?? '—'} · <b>provenance</b> {roles.provenance}
        </div>
        <div>
          <b>status</b> {roles.status}
          {roles.doc_kind ? (
            <>
              {' '}
              · <b>document kind</b> {roles.doc_kind}
            </>
          ) : null}
        </div>
        <div>
          <b>flags</b>{' '}
          {flags.length === 0 ? (
            <span className="muted">none</span>
          ) : (
            flags.map((f, i) => (
              <span key={`${f}-${i}`} className="flagline">
                <FlagChip flag={f} /> <code>{f}</code>{' '}
              </span>
            ))
          )}
        </div>
      </div>
    </section>
  )
}
