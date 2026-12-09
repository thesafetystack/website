// App shell: resolves the hash route, loads exactly the data that route needs, then dispatches.
//
// Gating is PER ROUTE. `routeNeeds` in useHash.ts is the table: `#/doc/:id` needs core.json plus its
// own detail bucket, `#/verify` needs core.json plus verify.json (its sampler loads the document rows
// itself, after the tables), everything else needs core.json plus the document rows (`docs/<k>.json`,
// all chunks in parallel, with progress).

import { useEffect, useState } from 'react'
import { DocPage } from './DocPage'
import { DocsPage } from './DocsPage'
import { MatrixPage } from './MatrixPage'
import { ModelPage } from './ModelPage'
import { NotFound } from './NotFound'
import { OrgPage } from './OrgPage'
import { SiteFooter, SiteHeader, useDocumentTitle } from './PageFurniture'
import { PersonPage } from './PersonPage'
import { TechniquesPage } from './TechniquesPage'
import { VerifyPage } from './VerifyPage'
import { loadCore, loadDocs, loadVerify } from './api'
import type { Core, Docs, Verify } from './contracts'
import type { Route } from './useHash'
import { parseRoute, routeNeeds, useHash } from './useHash'
import type { YearRange } from './yearFilter'

export default function App() {
  const [core, setCore] = useState<Core | null>(null)
  const [docs, setDocs] = useState<Docs | null>(null)
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [verify, setVerify] = useState<Verify | null>(null)
  const [yearRange, setYearRange] = useState<YearRange | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hash = useHash()
  const route = parseRoute(hash)
  const needs = routeNeeds(route)

  useEffect(() => {
    loadCore().then(setCore, (e) => setError(String(e)))
  }, [])

  useEffect(() => {
    if (needs.docs)
      loadDocs((loaded, total) => setProgress({ loaded, total })).then(setDocs, (e) => setError(String(e)))
  }, [needs.docs])

  useEffect(() => {
    if (needs.verify) loadVerify().then(setVerify, (e) => setError(String(e)))
  }, [needs.verify])

  return (
    <div className="app">
      <BackgroundGrid />
      <SiteHeader route={route} />
      <main className="page">
        {error ? (
          <LoadError detail={error} />
        ) : !core ? (
          <div className="loading">Loading…</div>
        ) : (
          <RouteView
            core={core}
            docs={docs}
            progress={progress}
            verify={verify}
            route={route}
            yearRange={yearRange}
            onYearRangeChange={setYearRange}
          />
        )}
      </main>
      {core ? (
        <div className="xfootwrap">
          <SiteFooter core={core} route={route} />
        </div>
      ) : null}
    </div>
  )
}

/** The website's faint isometric grid behind every page (two line patterns at ±21.8°). */
function BackgroundGrid() {
  return (
    <svg aria-hidden="true" className="bg-grid">
      <defs>
        <pattern id="bgGridA" width="44" height="44" patternUnits="userSpaceOnUse" patternTransform="rotate(21.8)">
          <line x1="0" y1="0" x2="44" y2="0" />
        </pattern>
        <pattern id="bgGridB" width="44" height="44" patternUnits="userSpaceOnUse" patternTransform="rotate(-21.8)">
          <line x1="0" y1="0" x2="44" y2="0" />
        </pattern>
      </defs>
      <rect x="0" y="0" width="100%" height="100%" fill="url(#bgGridA)" />
      <rect x="0" y="0" width="100%" height="100%" fill="url(#bgGridB)" />
    </svg>
  )
}

/** The one failure view for the data files. Says what happened in plain words and offers a reload;
 *  the technical message is there for whoever reports the problem. */
function LoadError({ detail }: { detail: string }) {
  useDocumentTitle('Error')
  return (
    <div className="err" role="alert">
      <h1>The data could not be loaded</h1>
      <p>The explorer could not load the files it needs. This is often temporary.</p>
      <p>
        <button type="button" className="chip" onClick={() => window.location.reload()}>
          Reload the page
        </button>
      </p>
      <details>
        <summary>Technical detail</summary>
        <code>{detail}</code>
      </details>
    </div>
  )
}

function RouteView({
  core,
  docs,
  progress,
  verify,
  route,
  yearRange,
  onYearRangeChange,
}: {
  core: Core
  docs: Docs | null
  progress: { loaded: number; total: number } | null
  verify: Verify | null
  route: Route
  yearRange: YearRange | null
  onYearRangeChange: (next: YearRange) => void
}) {
  // The gate: a route that needs the document rows or verify.json renders a loading note until they
  // arrive, so every page below can take a non-null value and stop re-checking. The casts below are
  // that guarantee restated for the typechecker, which cannot see through `routeNeeds`.
  const needs = routeNeeds(route)
  if (needs.docs && !docs) return <LoadingDocs progress={progress} />
  if (needs.verify && !verify) return <div className="loading">Loading data quality…</div>
  const rows = docs as Docs

  switch (route.view) {
    case 'matrix':
      return <MatrixPage core={core} docs={rows} yearRange={yearRange} onYearRangeChange={onYearRangeChange} />
    case 'docs':
      return <DocsPage core={core} docs={rows} yearRange={yearRange} onYearRangeChange={onYearRangeChange} />
    case 'doc':
      return <DocPage core={core} id={route.id} />
    case 'model':
      return <ModelPage core={core} docs={rows} id={route.id} />
    case 'org':
      return <OrgPage core={core} docs={rows} slug={route.slug} />
    case 'person':
      return <PersonPage core={core} docs={rows} name={route.name} />
    case 'verify':
      return <VerifyPage core={core} verify={verify as Verify} />
    case 'techniques':
      return <TechniquesPage core={core} docs={rows} yearRange={yearRange} onYearRangeChange={onYearRangeChange} />
    case 'notfound':
      return (
        <NotFound
          what={`There is no page at “${route.hash}”.`}
          detail="The explorer has Models (#/), Techniques (#/techniques), Documents (#/docs), document pages (#/doc/…), model pages (#/model/…), organisation pages (#/org/…), author pages (#/person/…), and Data quality (#/verify)."
          back={{ href: '#/', label: 'Models' }}
        />
      )
  }
}

function LoadingDocs({ progress }: { progress: { loaded: number; total: number } | null }) {
  return (
    <div className="loading" role="status">
      Loading the documents…
      {progress && progress.total > 0 ? (
        <>
          {' '}
          {progress.loaded} of {progress.total} parts
        </>
      ) : null}
    </div>
  )
}
