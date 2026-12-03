// `#/verify` — the spot-check page (route name kept for links; "Spot-check" in the navigation).
//
// What this page is for: looking at the annotations critically. The release's own annotation-quality
// table says how far the model-role labels agree with independent judges; the coverage tiles and the
// flag and rejected-candidate tables say what the annotation did with the name matcher's candidates;
// the sampler draws documents to read. Every number is an EXACT count over the whole export
// (verify.json, written by the export over all documents), except the draw, which says so.
//
// The document rows are loaded by this page itself (the sampler and the per-kind document recount
// need them). The route gate deliberately does NOT wait for them: the tables are the first paint.

import { useEffect, useMemo, useState } from 'react'
import { NodeLink, orgNameMap } from './DocList'
import { qualitySectionUrl, useDocumentTitle } from './PageFurniture'
import { externalLinkProps } from './embed'
import { Sampler } from './Sampler'
import { loadDocs } from './api'
import type { Core, DocRow, Verify } from './contracts'
import { FLAG_KINDS } from './contracts'
import { FLAG_GLOSS, FLAG_LABEL } from './palette'
import { crossCheck, flagKindDocs, isModelsQualityRow, pct, rankedCounts } from './verifyStats'
import { buildVocabIndex } from './vocab'
import type { VocabIndex } from './vocab'
import './verify.css'

export function VerifyPage({ core, verify }: { core: Core; verify: Verify }) {
  // The sampler is the only part that needs the whole corpus; the tables above render first.
  const [docs, setDocs] = useState<DocRow[] | null>(null)
  const [docsError, setDocsError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    loadDocs().then(
      (d) => {
        if (live) setDocs(d)
      },
      (e) => {
        if (live) setDocsError(String(e))
      },
    )
    return () => {
      live = false
    }
  }, [])
  return <VerifyView core={core} verify={verify} docs={docs} docsError={docsError} />
}

/** The page, a pure function of its data (renderable in a test without a DOM). */
export function VerifyView({
  core,
  verify,
  docs,
  docsError,
}: {
  core: Core
  verify: Verify
  docs: DocRow[] | null
  docsError: string | null
}) {
  useDocumentTitle('Spot-check')
  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const orgName = useMemo(() => orgNameMap(core), [core])
  const flagDocs = useMemo(() => (docs ? flagKindDocs(docs) : null), [docs])
  const disagreements = useMemo(() => (docs ? crossCheck(verify, docs) : []), [verify, docs])

  return (
    <div className="verifypage">
      <h1>Spot-check</h1>
      <p className="muted vnote">
        The annotations of release {core.release.id} looked at critically: how far they agree with
        independent judges, what the annotation did with the candidates the name matcher found, and
        random documents to read. Counts are exact over all {verify.totals.docs.toLocaleString()}{' '}
        documents.
      </p>
      {disagreements.length > 0 ? (
        <p className="warn vdrift" role="alert">
          The spot-check totals and the document rows disagree:{' '}
          {disagreements.map((d) => `${d.what} ${d.exported} in the totals, ${d.recounted} in the rows`).join('; ')}
          . They come from different exports, or one count is wrong.
        </p>
      ) : null}

      <Coverage core={core} verify={verify} />
      <Quality core={core} verify={verify} />
      <FlagKinds verify={verify} flagDocs={flagDocs} />
      <Rejected verify={verify} vocab={vocab} />
      <Annotators core={core} verify={verify} />

      {docsError ? (
        <section className="vsampler">
          <h2>Random documents</h2>
          <p className="warn">The documents could not be loaded, so the sampler is unavailable.</p>
        </section>
      ) : (
        <Sampler docs={docs} vocab={vocab} orgName={orgName} />
      )}
    </div>
  )
}

function Tile({ label, value, note }: { label: string; value: number; note?: string }) {
  return (
    <div className="vtile">
      <div className="vtnum">{value.toLocaleString()}</div>
      <div className="vtlabel">{label}</div>
      {note ? <div className="vtnote">{note}</div> : null}
    </div>
  )
}

function Coverage({ core, verify }: { core: Core; verify: Verify }) {
  const t = verify.totals
  return (
    <section className="vcov">
      <h2>Coverage</h2>
      <div className="vtiles">
        <Tile label="documents" value={t.docs} note={`release ${core.release.id}`} />
        <Tile label="with a model" value={core.counts.with_models} note={`${pct(core.counts.with_models, t.docs)} — a role at strength 1 or more`} />
        <Tile label="model annotation ok" value={t.roles_ok} note={pct(t.roles_ok, t.docs)} />
        <Tile label="annotation empty" value={t.roles_empty} note="no catalogue model found" />
        <Tile label="annotation failed" value={t.roles_failed} note="no answer in the release" />
        <Tile label="model rows" value={t.model_rows} note="(document, model) pairs with a role" />
        <Tile
          label="rejected candidates"
          value={t.zero_rows}
          note={`every role 0, in ${t.docs_with_zero_rows.toLocaleString()} documents`}
        />
        <Tile
          label="rejected candidates with no flag or several"
          value={t.zero_rows_unflagged + t.zero_rows_multi_flagged}
          note={`in ${t.docs_with_irregular_zero_rows.toLocaleString()} documents: ${t.zero_rows_unflagged.toLocaleString()} with no flag, ${t.zero_rows_multi_flagged.toLocaleString()} with several (the release asks for exactly one)`}
        />
        <Tile label="documents with flags" value={t.docs_with_flags} note={`${t.flags.toLocaleString()} flags`} />
        <Tile label="variant model rows" value={t.variant_rows} note="named derivatives of catalogue models" />
        <Tile label="extra model rows" value={t.extra_rows} note="models not in the catalogue" />
        <Tile label="with an organisation" value={core.counts.with_org} note={pct(core.counts.with_org, t.docs)} />
      </div>
    </section>
  )
}

function Quality({ core, verify }: { core: Core; verify: Verify }) {
  return (
    <section className="vquality">
      <h2>Annotation quality</h2>
      <p className="muted vnote">
        The release’s own table, verbatim: agreement of the release’s annotations with three
        language-model judges on samples of documents (the judges are language models, not human
        annotators). The model-roles row is highlighted. Method and caveats:{' '}
        <a href={qualitySectionUrl(core)} {...externalLinkProps()}>
          annotation quality
        </a>{' '}
        on the dataset card.
      </p>
      {verify.quality.length === 0 ? (
        <p className="muted emptyline">The release ships no annotation-quality table.</p>
      ) : (
        <div className="scrollx" tabIndex={0} role="region" aria-label="Annotation quality table">
          <table className="vtable">
            <thead>
              <tr>
                <th scope="col">judgement</th>
                <th scope="col">reference</th>
                <th scope="col">n</th>
                <th scope="col">precision</th>
                <th scope="col">recall</th>
                <th scope="col">F1</th>
              </tr>
            </thead>
            <tbody>
              {verify.quality.map((q) => (
                <tr key={`${q.judgement}|${q.reference}`} className={isModelsQualityRow(q) ? 'hl' : undefined} data-quality-models={isModelsQualityRow(q) ? '' : undefined}>
                  <td>{q.judgement}</td>
                  <td>{q.reference}</td>
                  <td>{q.n}</td>
                  <td className="num">{q.precision}</td>
                  <td className="num">{q.recall}</td>
                  <td className="num">{q.f1}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function FlagKinds({ verify, flagDocs }: { verify: Verify; flagDocs: Record<string, number> | null }) {
  return (
    <section className="vkinds">
      <h2>Flag kinds</h2>
      <p className="muted vnote">
        Why the annotation gave a name-matcher candidate every role 0, one flag per rejected candidate
        as the rubric asks (the model does not always comply: some rejected candidates have no flag,
        some two). Flags are counted as they occur; documents are counted once per kind.
      </p>
      <div className="scrollx" tabIndex={0} role="region" aria-label="Flag kinds table">
        <table className="vtable">
          <thead>
            <tr>
              <th scope="col">kind</th>
              <th scope="col">meaning</th>
              <th scope="col" className="num">
                flags
              </th>
              <th scope="col" className="num">
                documents
              </th>
            </tr>
          </thead>
          <tbody>
            {FLAG_KINDS.map((k) => (
              <tr key={k} data-flag-kind={k}>
                <td className="vkind">
                  {FLAG_LABEL[k]} <code>{k}</code>
                </td>
                <td>{FLAG_GLOSS[k]}</td>
                <td className="num">{verify.flag_kinds[k].toLocaleString()}</td>
                <td className="num">{flagDocs ? flagDocs[k].toLocaleString() : '…'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Rejected({ verify, vocab }: { verify: Verify; vocab: VocabIndex }) {
  const rows = verify.rejected_nodes
  return (
    <section className="vzero">
      <h2>Rejected candidates by model</h2>
      <p className="muted vnote">
        The {rows.length} models the annotation most often rejected: candidate rows the name matcher
        produced for the model, how many of them got every role 0, and the flags naming the model on
        those rows (a row named by two kinds counts under both). A model rejected again and again is
        usually a name the matcher misreads.
      </p>
      {rows.length === 0 ? (
        <p className="muted emptyline">No rejected candidates in this export.</p>
      ) : (
        <div className="vtablewrap scrollx" tabIndex={0} role="region" aria-label="Rejected candidates table">
          <table className="vtable">
            <thead>
              <tr>
                <th scope="col">model</th>
                <th scope="col" className="num">
                  candidates
                </th>
                <th scope="col" className="num">
                  rejected
                </th>
                {(['subsumed', 'bib_only', 'matcher_fp', 'not_found'] as const).map((k) => (
                  <th scope="col" className="num" key={k} title={FLAG_GLOSS[k]}>
                    {FLAG_LABEL[k]}
                  </th>
                ))}
                <th scope="col" className="num" title="rejected rows no flag names">
                  no flag
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.node} data-rejected-node={r.node}>
                  <td>
                    <NodeLink vocab={vocab} id={r.node} />
                  </td>
                  <td className="num">{r.rows.toLocaleString()}</td>
                  <td className="num">
                    {r.zero_rows.toLocaleString()} <span className="muted">({pct(r.zero_rows, r.rows)})</span>
                  </td>
                  <td className="num">{r.by_flag.subsumed.toLocaleString()}</td>
                  <td className="num">{r.by_flag.bib_only.toLocaleString()}</td>
                  <td className="num">{r.by_flag.matcher_fp.toLocaleString()}</td>
                  <td className="num">{r.by_flag.not_found.toLocaleString()}</td>
                  <td className="num">{r.by_flag.none.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function Annotators({ core, verify }: { core: Core; verify: Verify }) {
  const annotators = rankedCounts(verify.annotators)
  const provenance = rankedCounts(verify.provenance)
  return (
    <section className="vannot">
      <h2>Who annotated</h2>
      <p className="muted vnote">
        The model that produced each document’s model roles. Documents the main model
        {core.release.annotator ? (
          <>
            {' '}
            (<code>{core.release.annotator}</code>)
          </>
        ) : null}{' '}
        refused carry a stand-in annotation by another model, marked with provenance “override”; they
        are not in the annotation-quality samples.
      </p>
      <div className="vtwo">
        <div className="scrollx" tabIndex={0} role="region" aria-label="Annotators table">
          <table className="vtable">
            <thead>
              <tr>
                <th scope="col">annotator</th>
                <th scope="col" className="num">
                  documents
                </th>
              </tr>
            </thead>
            <tbody>
              {annotators.map((a) => (
                <tr key={a.node}>
                  <td>
                    <code>{a.node}</code>
                  </td>
                  <td className="num">{a.count.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="scrollx" tabIndex={0} role="region" aria-label="Provenance table">
          <table className="vtable">
            <thead>
              <tr>
                <th scope="col">provenance</th>
                <th scope="col" className="num">
                  documents
                </th>
              </tr>
            </thead>
            <tbody>
              {provenance.map((p) => (
                <tr key={p.node}>
                  <td>{p.node}</td>
                  <td className="num">{p.count.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  )
}
