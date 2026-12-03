// `#/org/:id` — the organisation side of the same shape (DESIGN §3 page 5).
//
// A document's organisations rest on two bases (export/channel_orgs.yaml and the release's
// affiliation annotation):
//   channel      published on the organisation's own blog or card page
//   affiliation  named in the byline affiliations of a paper (the affiliation annotation runs on
//                papers, preprints, conference and journal articles with a full text)
// A document can arrive here by either, and by both. The header states the mix rather than averaging
// it away, because the two are not the same kind of evidence.
//
// Membership is by the organisation vocabulary's `parent` chain: the page of Google holds the
// documents of Google DeepMind and Google Research too, and lists those units with their counts.
//
// What is NOT true: author names are not disambiguated, and a document "of" an organisation is one
// that names it or came through its channel — not "everything this organisation produced".
//
// `unattributed` is a first-class id (no organisation recorded on either basis), because it is the
// largest single group and a reader must be able to land on exactly it from a document's chip.

import { useMemo } from 'react'
import { DocList, UNATTRIBUTED_ORG_SLUG, orgNameMap } from './DocList'
import { NodeTouchSummary } from './NodeTouchSummary'
import { NotFound } from './NotFound'
import { useDocumentTitle } from './PageFurniture'
import type { Core, DocRow, Docs } from './contracts'
import { docInOrg, docOrgs, orgBases, orgClosure } from './rollup'
import { buildVocabIndex } from './vocab'
import './org.css'

/** The documents of one organisation (or of none) and how they got there. */
export function orgDocSet(
  docs: readonly DocRow[],
  core: Pick<Core, 'orgs'>,
  id: string,
): { rows: DocRow[]; channel: number; affiliation: number } {
  if (id === UNATTRIBUTED_ORG_SLUG) {
    return { rows: docs.filter((d) => docOrgs(d).length === 0), channel: 0, affiliation: 0 }
  }
  const closure = orgClosure(core)
  const rows: DocRow[] = []
  let channel = 0
  let affiliation = 0
  for (const d of docs) {
    if (!docInOrg(d, id, closure)) continue
    rows.push(d)
    const b = orgBases(d, id, closure)
    if (b.channel) channel += 1
    if (b.affiliation) affiliation += 1
  }
  return { rows, channel, affiliation }
}

/** The direct units of an organisation that have documents, with the documents of each (the unit
 *  and its own units), most first. */
export function subUnits(
  docs: readonly DocRow[],
  core: Pick<Core, 'orgs'>,
  id: string,
): { id: string; name: string; docs: number }[] {
  const kids = Object.entries(core.orgs).filter(([, o]) => o.parent === id)
  if (kids.length === 0) return []
  const closure = orgClosure(core)
  const counts = new Map<string, number>(kids.map(([k]) => [k, 0]))
  for (const d of docs) {
    const hit = new Set<string>()
    for (const o of docOrgs(d)) for (const a of closure(o)) if (counts.has(a)) hit.add(a)
    for (const k of hit) counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return kids
    .map(([k, o]) => ({ id: k, name: o.name, docs: counts.get(k) ?? 0 }))
    .filter((u) => u.docs > 0)
    .sort((a, b) => b.docs - a.docs || a.name.localeCompare(b.name))
}

export function OrgPage({ core, docs, slug }: { core: Core; docs: Docs; slug: string }) {
  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const isNone = slug === UNATTRIBUTED_ORG_SLUG
  const org = isNone ? null : (core.orgs[slug] ?? null)
  const known = isNone || org !== null
  const set = useMemo(
    () => (known ? orgDocSet(docs, core, slug) : { rows: [], channel: 0, affiliation: 0 }),
    [docs, core, slug, known],
  )
  const units = useMemo(() => (org ? subUnits(docs, core, slug) : []), [docs, core, slug, org])
  useDocumentTitle(isNone ? 'No organisation recorded' : (org?.name ?? 'Not found'))

  const orgName = useMemo(() => orgNameMap(core), [core])

  if (!known) {
    return (
      <NotFound
        what={`There is no organisation with id “${slug}” among the organisations of this release’s documents.`}
        detail={`Organisation ids are those of the organisation vocabulary ${core.release.taxonomies.orgs}; documents with no organisation are at #/org/${UNATTRIBUTED_ORG_SLUG}.`}
        back={{ href: '#/', label: 'Models' }}
      />
    )
  }

  const channels = Object.entries(core.channel_orgs.mapped)
    .filter(([, o]) => o === slug)
    .map(([c]) => c)
  const parent = org?.parent ? core.orgs[org.parent] : undefined
  const n = set.rows.length

  return (
    <div className="orgpage" data-org={slug} data-total={n}>
      {org && org.parent && parent ? (
        <nav className="mcrumbs" aria-label="Parent organisation">
          part of <a href={`#/org/${encodeURIComponent(org.parent)}`}>{parent.name}</a>
        </nav>
      ) : null}
      <h1>{isNone ? 'No organisation recorded' : (org?.name ?? slug)}</h1>
      {org ? (
        <p className="muted">
          {org.type}
          {org.tags.length > 0 ? ` · ${org.tags.join(', ')}` : ''} · <code>{slug}</code>
        </p>
      ) : null}
      <p className="mstats">
        <b>{n.toLocaleString()}</b> document{n === 1 ? '' : 's'}
        {!isNone ? (
          <>
            {' '}
            · <span data-basis="affiliation">{set.affiliation.toLocaleString()}</span> named in the byline
            affiliations · <span data-basis="channel">{set.channel.toLocaleString()}</span> published on
            its own channel{channels.length > 0 ? ` (${channels.join(', ')})` : ''}
          </>
        ) : null}
      </p>
      <p className="orgnote">
        {isNone ? (
          <>
            Documents with no organisation on either basis: not published on an organisation’s own
            blog or card page, and no byline affiliation recorded (the affiliation annotation runs only
            on papers, preprints, conference and journal articles with a full text). The largest single
            group of the corpus.
          </>
        ) : (
          <>
            A document is here when it was published on this organisation’s own blog or card page, or
            when its byline affiliations name the organisation{units.length > 0 ? ' or one of its units' : ''}.
            Neither is a claim about employment, and author names are not disambiguated.
          </>
        )}
      </p>

      {units.length > 0 ? (
        <section>
          <h2>Units</h2>
          <ul className="plainlist">
            {units.map((u) => (
              <li key={u.id}>
                <a href={`#/org/${encodeURIComponent(u.id)}`}>{u.name}</a>{' '}
                <span className="muted">{u.docs.toLocaleString()} documents</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <NodeTouchSummary docs={set.rows} vocab={vocab} subject="organisation" />

      <h2>Documents</h2>
      <DocList
        rows={set.rows}
        vocab={vocab}
        orgName={orgName}
        columns={{ org: !isNone }}
        empty="No document of this release has this organisation."
      />
    </div>
  )
}
