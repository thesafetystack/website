// `#/person/:name` — author page (DESIGN §3 page 6).
//
// The document set comes from `api.loadAuthorDocs(name)` (the inverted index over the FULL bylines,
// `authors/<bucket>.json`), NOT from `DocRow.a`, which keeps only the first six names and would
// silently drop most of the authors of a large collaboration. `name` is the exact, un-normalised
// string from the route (`useHash` decodes it once) — the "not disambiguated" note is permanent, not
// a placeholder: one name can be several people, and one person can appear under several spellings.

import { useEffect, useMemo, useState } from 'react'
import { DocList, orgNameMap } from './DocList'
import { NodeTouchSummary } from './NodeTouchSummary'
import { NotFound } from './NotFound'
import { useDocumentTitle } from './PageFurniture'
import { loadAuthorDocs } from './api'
import type { Core, Docs } from './contracts'
import { buildVocabIndex } from './vocab'
import './person.css'

/** Document rows for a set of doc ids, preserving `docs`' order — the join the author index needs,
 *  since it carries only ids and the rows carry the data. */
export function resolveAuthorDocs(ids: readonly string[], docs: Docs): Docs {
  const idSet = new Set(ids)
  return docs.filter((d) => idSet.has(d.id))
}

export function PersonPage({ core, docs, name }: { core: Core; docs: Docs; name: string }) {
  const [ids, setIds] = useState<string[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const vocab = useMemo(() => buildVocabIndex(core), [core])
  const orgName = useMemo(() => orgNameMap(core), [core])

  useEffect(() => {
    let live = true
    setIds(null)
    setError(null)
    loadAuthorDocs(name).then(
      (a) => live && setIds(a),
      (e) => live && setError(e),
    )
    return () => {
      live = false
    }
  }, [name])

  const personDocs = useMemo(() => (ids ? resolveAuthorDocs(ids, docs) : []), [ids, docs])
  return (
    <PersonView name={name} ids={ids} error={error} personDocs={personDocs} vocab={vocab} orgName={orgName} />
  )
}

/** The view, a pure function of the loaded state (renderable in a test without a DOM). */
export function PersonView({
  name,
  ids,
  error,
  personDocs,
  vocab,
  orgName,
}: {
  name: string
  ids: readonly string[] | null
  error: unknown
  personDocs: Docs
  vocab: ReturnType<typeof buildVocabIndex>
  orgName: ReadonlyMap<string, string>
}) {
  useDocumentTitle(ids && ids.length === 0 ? 'Not found' : name)
  if (error) {
    return (
      <div className="err" role="alert">
        <h1>{name}</h1>
        <p>The author index could not be loaded. This is often temporary; reloading the page may help.</p>
        <details>
          <summary>Technical detail</summary>
          <code>{String(error)}</code>
        </details>
      </div>
    )
  }
  if (ids === null) return <div className="loading">Loading the author index…</div>
  if (ids.length === 0) {
    return (
      <NotFound
        what={`No document of this release has an author named exactly “${name}”.`}
        detail="Names are the strings the bibliographic records give, not normalised or matched loosely — check spelling, punctuation, initials and diacritics against a document's author list (the documents page searches author names)."
      />
    )
  }
  return (
    <div className="personpage" data-person={name} data-total={personDocs.length}>
      <h1>{name}</h1>
      <p className="warn">
        Author names are not disambiguated — one name can be several people, and one person can appear
        under several spellings. This page lists the documents whose byline carries this exact name.
      </p>
      <p className="muted">
        {personDocs.length.toLocaleString()} document{personDocs.length === 1 ? '' : 's'}
        {ids.length !== personDocs.length ? (
          <span className="warn">
            {' '}
            (the author index lists {ids.length}; {ids.length - personDocs.length} of them are not among
            the loaded documents)
          </span>
        ) : null}
      </p>

      <NodeTouchSummary docs={personDocs} vocab={vocab} subject="person" />

      <h2>Documents</h2>
      <DocList rows={personDocs} vocab={vocab} orgName={orgName} empty="No documents found for this author." />
    </div>
  )
}
