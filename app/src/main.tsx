import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { initEmbed } from './embed'
import './site-tokens.css'
import './styles.css'

// Embedded mode and the initial theme come from the query string, once per page load (embed.ts). The
// pre-paint script in index.html has already set both attributes; this repeats it in case it did not run.
const embed = initEmbed(window.location.href)
if (embed.embed) document.documentElement.setAttribute('data-embed', '')
if (embed.theme) document.documentElement.setAttribute('data-theme', embed.theme)

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
