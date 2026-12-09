import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { knownDocsShards, loadCore, loadVerify, prefetchData } from './api'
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

// Start fetching the route's data before React mounts so core.json and the data chunks download in
// parallel instead of serially behind core.json.
const initialRoute = parseRoute(window.location.hash)
const initialNeeds = routeNeeds(initialRoute)
loadCore().catch(() => {})
if (initialNeeds.verify) loadVerify().catch(() => {})
if (initialNeeds.docs) {
  const n = knownDocsShards()
  for (let k = 0; k < n; k++) prefetchData(`docs/${k}.json`)
}
if (initialRoute.view === 'techniques') {
  loadTechniques().catch(() => {})
  const n = knownDocsShards()
  for (let k = 0; k < n; k++) prefetchData(`techs/${k}.json`)
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
