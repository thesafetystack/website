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
import { hasInitialSnapshots, loadCore, loadDocs, loadMatrixInitial, loadVerify } from './api'
import type { Core, Docs, Verify } from './contracts'
import type { MatrixInitial } from './initialSnapshots'
import { loadTechInitial, loadTechniques } from './techApi'
import type { Route } from './useHash'
import { parseRoute, routeNeeds, useHash } from './useHash'
import type { YearRange } from './yearFilter'

export default function App() {
  const [core, setCore] = useState<Core | null>(null)
  const [matrixInitial, setMatrixInitial] = useState<MatrixInitial | null>(null)
  const [docs, setDocs] = useState<Docs | null>(null)
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [verify, setVerify] = useState<Verify | null>(null)
  const [yearRange, setYearRange] = useState<YearRange | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hash = useHash()
  const route = parseRoute(hash)
  const needs = routeNeeds(route)
  const useInstant = hasInitialSnapshots()

  useEffect(() => {
    loadCore().then(setCore, (e) => setError(String(e)))
  }, [])

  // On Models / Techniques with precomputed snapshots: fetch the small (~145 KB / ~53 KB gzipped) initial
  // snapshot first so the table renders immediately, then kick off the 11 MB docs chunks in the
  // background without competing for first-paint bandwidth.
  useEffect(() => {
    if (!core || !useInstant || docs) return
    if (route.view !== 'matrix' && route.view !== 'techniques') return
    let live = true
    const startDocs = () =>
      loadDocs((loaded, total) => live && setProgress({ loaded, total })).then(
        (d) => live && setDocs(d),
        (e) => live && setError(String(e)),
      )
    if (route.view === 'matrix') {
      if (matrixInitial) {
        startDocs()
      } else {
        loadMatrixInitial(core).then((snap) => {
          if (live && snap) setMatrixInitial(snap)
          startDocs()
        })
      }
    } else {
      loadTechniques()
        .then((t) => loadTechInitial(core, t))
        .catch(() => null)
        .finally(() => {
          if (live) startDocs()
        })
    }
    return () => {
      live = false
    }
  }, [core, useInstant, route.view, matrixInitial, docs])

  useEffect(() => {
    if (!needs.docs) return
    if (useInstant && (route.view === 'matrix' || route.view === 'techniques') && !docs) return
    loadDocs((loaded, total) => setProgress({ loaded, total })).then(setDocs, (e) => setError(String(e)))
  }, [needs.docs, useInstant, route.view, docs])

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
            matrixInitial={matrixInitial}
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
  matrixInitial,
  progress,
  verify,
  route,
  yearRange,
  onYearRangeChange,
}: {
  core: Core
  docs: Docs | null
  matrixInitial: MatrixInitial | null
  progress: { loaded: number; total: number } | null
  verify: Verify | null
  route: Route
  yearRange: YearRange | null
  onYearRangeChange: (next: YearRange) => void
}) {
  // Models and Techniques can render immediately from precomputed initial snapshots while `docs`
  // downloads in the background; every other docs-needing route gates on `docs` directly.
  const needs = routeNeeds(route)
  const instantMatrix = route.view === 'matrix' && matrixInitial !== null
  const instantTech = route.view === 'techniques' && hasInitialSnapshots()
  if (needs.docs && !docs && !instantMatrix && !instantTech) return <LoadingDocs progress={progress} />
  if (needs.verify && !verify) return <div className="loading">Loading data quality…</div>
  const rows = docs as Docs

  switch (route.view) {
    case 'matrix':
      return (
        <MatrixPage
          core={core}
          docs={docs}
          initialSnapshot={matrixInitial}
          docsProgress={progress}
          yearRange={yearRange}
          onYearRangeChange={onYearRangeChange}
        />
      )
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
      return (
        <TechniquesPage
          core={core}
          docs={docs}
          docsProgress={progress}
          yearRange={yearRange}
          onYearRangeChange={onYearRangeChange}
        />
      )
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
