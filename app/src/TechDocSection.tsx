// The document page's "Safety techniques" section: the document's technique annotation as the
// release ships it (tdoc/<bucket>.json), with each technique's group from the draft grouping
// (techniques.json). Loaded after the rest of the page and on its own: a failure here says so in the
// section and leaves the page alone.
//
// Hooks for automated checks: the section `data-tech-section` (`data-state` loading | ok | error);
// each technique row `data-technique="<id>"` (group-node rows add `data-group-node`); its role badges
// `data-role` / `data-strength`; each quote `data-tquote` with `data-anchored`; flags `data-tflag`.

import type { CSSProperties } from 'react'
import { useEffect, useState } from 'react'
import { DataError } from './api'
import { cellStyle, paintDensity } from './palette'
import { loadDocTechniques, loadTechniques } from './techApi'
import type { TechDetail, TechDetailRow, TechRole, Techniques } from './techContracts'
import { TECH_ROLES } from './techContracts'
import './techniques.css'

/** One line per role, for tooltips and the role list (paraphrased from the release's VOCABULARY.md). */
export const TECH_ROLE_GLOSS: Record<TechRole, string> = {
  mentioned: 'the technique is named or unambiguously described (the presence role, at least every other role)',
  cited_work: 'the document relays or builds on other work’s claims or results about it',
  discussed: 'the document explains, compares, surveys or endorses it in its own voice, without running it',
  used: 'part of the document’s own method, pipeline, experiment or shipped system',
  evaluated: 'the document runs experiments whose results are about the technique itself',
  modified: 'the document alters or extends an existing named technique',
  introduced: 'the document proposes the technique, or its own new method falls within it',
  analyzed: 'theoretical, mechanistic or formal analysis of why or how it works or fails',
  attested_use: 'a first-party report that it runs in a real deployment',
  suspected_use: 'a third party argues from evidence that a deployed system uses it',
  considered: 'weighed as a course of action: recommended, or set aside',
  critiqued: 'the document argues in its own voice that the technique is limited or fails',
}

const STRENGTH_WORD = ['absent', 'trace', 'minor but real', 'substantial', 'central']

export const UNVERIFIED_NOTE =
  'quote_unverified: none of the row’s quotes was found in the document’s converted text, so its quotes may be paraphrases, a model’s inventions or passages the conversion garbled; the release keeps such rows so that the failure stays visible.'
export const UNANCHORED_NOTE = 'A quote marked “not found in the text” was not found in the converted text (anchored = false).'

type State = { state: 'loading' } | { state: 'ok'; detail: TechDetail; techniques: Techniques } | { state: 'error'; error: unknown }

export function TechDocSection({ id }: { id: string }) {
  const [s, setS] = useState<State>({ state: 'loading' })
  useEffect(() => {
    let live = true
    setS({ state: 'loading' })
    Promise.all([loadTechniques(), loadDocTechniques(id)]).then(
      ([techniques, detail]) => live && setS({ state: 'ok', detail, techniques }),
      (error) => live && setS({ state: 'error', error }),
    )
    return () => {
      live = false
    }
  }, [id])

  return (
    <section data-tech-section="" data-state={s.state}>
      <h2>
        Safety techniques{' '}
        {s.state === 'ok' && s.detail.techniques ? (
          <span className="muted">
            ({s.detail.techniques.filter((r) => r.node === 'technique').length} techniques of the taxonomy)
          </span>
        ) : null}
      </h2>
      {s.state === 'loading' ? <p className="muted">Loading the technique annotation…</p> : null}
      {s.state === 'error' ? (
        <p className="notgraded">
          {s.error instanceof DataError && s.error.notFound
            ? 'This export has no technique annotation for this document.'
            : `The technique annotation could not be loaded (${s.error instanceof Error ? s.error.message : String(s.error)}).`}
        </p>
      ) : null}
      {s.state === 'ok' ? <TechDetailView detail={s.detail} techniques={s.techniques} /> : null}
    </section>
  )
}

/** The section body, a pure function of the loaded data (what the render tests call). */
export function TechDetailView({ detail, techniques }: { detail: TechDetail; techniques: Techniques }) {
  const byId = new Map(techniques.techniques.map((t) => [t.id, t]))
  const groupShort = new Map(techniques.groups.map((g) => [g.id, g.short]))
  const groupNodes = new Map(techniques.group_nodes.map((g) => [g.id, g]))
  const rows = detail.techniques
  const own = (rows ?? []).filter((r) => r.node === 'technique')
  // Strongest first; release order among equals (Array.sort is stable).
  own.sort((a, b) => maxOf(b) - maxOf(a))
  const generic = (rows ?? []).filter((r) => r.node === 'group')
  const unverified = own.some((r) => r.flags.includes('quote_unverified')) || generic.some((r) => r.flags.includes('quote_unverified'))
  const unanchored = (rows ?? []).some((r) => r.quotes.some((q) => !q.anchored))
  const docFlags = detail.flags ?? []
  return (
    <>
      <p className="tnote">
        The techniques a language model read in this document, with the role each plays (strength 1–4: 1
        trace, 2 minor but real, 3 substantial, 4 central) and the quotes it gave, as the release ships them
        (techniques taxonomy {techniques.taxonomy.version}). The group next to each technique comes from a
        draft editorial grouping of the taxonomy (grouping {techniques.grouping.version}), not from the
        annotation.
      </p>
      {rows === null ? (
        <p className="notgraded">
          The technique annotation failed for this document{detail.error_class ? ` (${detail.error_class})` : ''}; the
          release has no answer for it.
        </p>
      ) : own.length === 0 ? (
        <p className="notgraded">The annotation found no technique of the taxonomy in this document.</p>
      ) : (
        <table className="rolestbl ttbl">
          <tbody>
            {own.map((r, i) => {
              const t = byId.get(r.slug)
              return (
                <tr key={`${r.slug}-${i}`} data-technique={r.slug}>
                  <td className="rnode">
                    <b>{t?.name ?? r.slug}</b>
                    <div className="muted rid">
                      {t ? `${groupShort.get(t.group) ?? t.group} · ${t.kind}` : 'not in techniques.json'}
                    </div>
                    <div className="muted rid">{r.slug}</div>
                  </td>
                  <RowBody row={r} />
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {generic.length > 0 ? (
        <div className="tgeneric">
          <h3>Generic mentions of a field</h3>
          <p className="tnote">
            Umbrella entries of the taxonomy (its group nodes) that the annotation uses when a document names
            a whole field rather than a technique. They belong to no group and are not counted on the
            techniques view.
          </p>
          <table className="rolestbl ttbl">
            <tbody>
              {generic.map((r, i) => (
                <tr key={`${r.slug}-${i}`} data-technique={r.slug} data-group-node="">
                  <td className="rnode">
                    <b>{groupNodes.get(r.slug)?.name ?? r.slug}</b>
                    <div className="muted rid">{r.slug}</div>
                  </td>
                  <RowBody row={r} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {unverified ? <p className="tnote" data-unverified-note="">Rows marked {UNVERIFIED_NOTE}</p> : null}
      {unanchored ? <p className="tnote">{UNANCHORED_NOTE}</p> : null}
      {docFlags.length > 0 ? (
        <p className="tnote">
          Document flags of the technique annotation:{' '}
          {docFlags.map((f, i) => (
            <span key={`${f}-${i}`} className="chipsm" data-tflag={f}>
              {f}
            </span>
          ))}{' '}
          (<code>menu_gap:</code> a technique the taxonomy lacks, as the document writes it).
        </p>
      ) : null}
      <p className="tnote">
        Annotation: {detail.annotator ?? 'no annotator recorded'} · {detail.provenance} · status {detail.status}
        {detail.doc_kind ? ` · read as ${detail.doc_kind}` : ''}
        {detail.taxonomy_version ? ` · taxonomy ${detail.taxonomy_version}` : ''}
      </p>
    </>
  )
}

function maxOf(r: TechDetailRow): number {
  return Math.max(0, ...Object.values(r.roles).map((s) => s ?? 0))
}

function RowBody({ row }: { row: TechDetailRow }) {
  const roles = TECH_ROLES.filter((role) => (row.roles[role] ?? 0) > 0)
  return (
    <>
      <td className="rbadges">
        <span className="rbs">
          {roles.map((role) => {
            const s = row.roles[role] ?? 0
            return (
              <span
                key={role}
                className="rb paint"
                data-role={role}
                data-strength={s}
                style={cellStyle(paintDensity(s, 4)) as CSSProperties}
                title={`${role} ${s}/4 (${STRENGTH_WORD[s]}): ${TECH_ROLE_GLOSS[role]}`}
              >
                {role.replace('_', ' ')}
                <b>{s}</b>
              </span>
            )
          })}
        </span>
        {row.flags.length > 0 ? (
          <div className="tflags">
            {row.flags.map((f, i) => (
              <span key={`${f}-${i}`} className={f === 'quote_unverified' ? 'flagchip' : 'chipsm'} data-tflag={f}>
                {f}
              </span>
            ))}
          </div>
        ) : null}
      </td>
      <td className="rev">
        {row.quotes.length > 0 ? (
          <details>
            <summary>Quotes ({row.quotes.length})</summary>
            {row.quotes.map((q, i) => (
              <div className="tq" key={i}>
                <blockquote data-tquote="" data-anchored={String(q.anchored)}>
                  {q.text}
                </blockquote>
                {!q.anchored ? <span className="flagchip">not found in the text</span> : null}
              </div>
            ))}
          </details>
        ) : (
          <span className="muted noquote">no quote in the release</span>
        )}
        {row.note ? <div className="rnote">{row.note}</div> : null}
      </td>
    </>
  )
}
