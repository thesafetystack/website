// Embedded mode: the explorer framed inside another page (the project website). Pure functions for the
// three decisions it rests on, so they can be tested without a browser:
//
//  - the page URL's query string (before the `#`): `embed=1` turns the mode on (the explorer's copy of
//    the website header is not drawn); `theme=dark|light` sets the initial colour scheme, embedded or
//    not, without storing it. index.html's pre-paint script reads the same two parameters, so the first
//    frame is already right; keep the two in step.
//  - which window origins may set the theme by `postMessage`: the website, a local parent page, and the
//    origins named at build time in `VITE_EMBED_PARENT_ORIGINS`. Nothing else is accepted and nothing
//    is sent back.
//  - the one message accepted: `{type: "tss-theme", theme: "dark" | "light"}`.
//
// In embedded mode every link that leaves the explorer opens in a new tab (`externalLinkProps`), so the
// frame never shows a foreign page.

export type Theme = 'dark' | 'light'

export interface EmbedQuery {
  embed: boolean
  theme: Theme | null
}

/** `embed` and `theme` from a page URL's query string; the hash part is not read. */
export function parseEmbedQuery(href: string): EmbedQuery {
  let search = ''
  try {
    search = new URL(href).search
  } catch {
    return { embed: false, theme: null }
  }
  const q = new URLSearchParams(search)
  const theme = q.get('theme')
  return { embed: q.get('embed') === '1', theme: theme === 'dark' || theme === 'light' ? theme : null }
}

const LOCAL_ORIGIN = /^http:\/\/127\.0\.0\.1(?::\d{1,5})?$/

/** The origins of a comma-separated list such as `VITE_EMBED_PARENT_ORIGINS`: entries trimmed, empty
 *  entries dropped. Each entry must be exactly an `http:` or `https:` origin (scheme, host, optional
 *  port; no path, no trailing slash, no wildcard); anything else throws, so a mistyped setting stops
 *  the page instead of silently allowing nothing or the wrong thing. */
export function parseOriginList(value: string | undefined): string[] {
  const out: string[] = []
  for (const raw of (value ?? '').split(',')) {
    const entry = raw.trim()
    if (entry === '') continue
    let origin: string | null = null
    try {
      const u = new URL(entry)
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !entry.includes('*')) origin = u.origin
    } catch {
      origin = null
    }
    if (origin !== entry) throw new Error(`VITE_EMBED_PARENT_ORIGINS: ${JSON.stringify(entry)} is not an exact http(s) origin`)
    out.push(entry)
  }
  return out
}

/** Further parent origins, fixed at build time: `VITE_EMBED_PARENT_ORIGINS`, comma-separated exact
 *  origins, empty when unset. */
export const EMBED_PARENT_ORIGINS: readonly string[] = parseOriginList(import.meta.env.VITE_EMBED_PARENT_ORIGINS)

/** May a window of this origin set the theme? Exactly `https://thesafetystack.ai`, `http://127.0.0.1`
 *  with any port, or exactly one of `extra` (by default the build's `VITE_EMBED_PARENT_ORIGINS`). */
export function isAllowedOrigin(origin: string, extra: readonly string[] = EMBED_PARENT_ORIGINS): boolean {
  return origin === 'https://thesafetystack.ai' || LOCAL_ORIGIN.test(origin) || extra.includes(origin)
}

/** The theme a message asks for, or null for anything that is not exactly the accepted message. */
export function themeFromMessage(data: unknown): Theme | null {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
  const d = data as Record<string, unknown>
  if (d.type !== 'tss-theme') return null
  return d.theme === 'dark' || d.theme === 'light' ? d.theme : null
}

// The mode is fixed for a page load: main.tsx calls `initEmbed` once before the first render.
let current: EmbedQuery = { embed: false, theme: null }

export function initEmbed(href: string): EmbedQuery {
  current = parseEmbedQuery(href)
  return current
}

export function isEmbedded(): boolean {
  return current.embed
}

const NEW_TAB = { target: '_blank', rel: 'noopener noreferrer' } as const

/** Props for a link that leaves the explorer: a new tab when embedded, nothing otherwise. */
export function externalLinkProps(): { target?: string; rel?: string } {
  return current.embed ? NEW_TAB : {}
}
