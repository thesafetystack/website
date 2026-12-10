import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { hasInitialSnapshots, knownDocsShards, loadCore, loadVerify, prefetchData } from './api'
import { initEmbed } from './embed'
import { loadTechniques } from './techApi'
import { parseRoute, routeNeeds } from './useHash'
import './site-tokens.css'
import './styles.css'

// Embedded mode and the initial theme come from the query string, once per page load (embed.ts). The
// pre-paint script in index.html has already set both attributes; this repeats it in case it did not run.
const embed = initEmbed(window.location.href)
if (embed.embed) document.documentElement.setAttribute('data-embed', '')
if (embed.theme) document.documentElement.setAttribute('data-theme', embed.theme)

// Start fetching the route's first-paint data before React mounts. When precomputed initial snapshots
// exist, Models and Techniques prioritise the small (~145 KB / ~53 KB gzipped) snapshot alongside core.json so
// the 11 MB document chunks never compete for first-paint bandwidth.
const initialRoute = parseRoute(window.location.hash)
const initialNeeds = routeNeeds(initialRoute)
const instant = hasInitialSnapshots()
loadCore().catch(() => {})
if (initialNeeds.verify) loadVerify().catch(() => {})
if (instant && initialRoute.view === 'matrix') {
  prefetchData('matrix-initial.json')
} else if (instant && initialRoute.view === 'techniques') {
  loadTechniques().catch(() => {})
  prefetchData('tech-initial.json')
} else if (initialNeeds.docs) {
  const n = knownDocsShards()
  for (let k = 0; k < n; k++) prefetchData(`docs/${k}.json`)
  if (initialRoute.view === 'techniques') {
    loadTechniques().catch(() => {})
    for (let k = 0; k < n; k++) prefetchData(`techs/${k}.json`)
  }
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
