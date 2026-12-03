// The furniture every view shares: the site header with the navigation, the one-line statement of
// which data the page shows, the note that goes with the matrix, the footer, and the document title.
// Plain semantic markup (landmarks, one `h1` per view, which the views own); the look lives in the
// stylesheets (site-tokens.css for everything borrowed from the website). Every value about the data comes from core.json, so a new export changes the page
// without a code change.

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { Core } from './contracts'
import { externalLinkProps, isAllowedOrigin, isEmbedded, themeFromMessage } from './embed'
import { loadTechniques } from './techApi'
import type { Techniques } from './techContracts'
import type { Route } from './useHash'

export const PROJECT_NAME = 'The Safety Stack'
export const PROJECT_URL = 'https://thesafetystack.ai/'
export const TOOL_NAME = 'Dataset explorer'
export const DATA_REPO_URL = 'https://github.com/thesafetystack/the-safety-stack'
export const ISSUE_FORMS_URL = 'https://github.com/thesafetystack/the-safety-stack/issues/new/choose'
export const CONTACT_EMAIL = 'info@thesafetystack.ai'

/** `{View} — Dataset explorer — The Safety Stack`, the title pattern of every route. */
export function pageTitle(view: string): string {
  return `${view} — ${TOOL_NAME} — ${PROJECT_NAME}`
}

/** Sets `document.title` for as long as the calling view is mounted. A no-op outside a browser (the
 *  render tests run without a DOM). */
export function useDocumentTitle(view: string): void {
  useEffect(() => {
    if (typeof document !== 'undefined') document.title = pageTitle(view)
  }, [view])
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `2026-11-22` → `22 Nov 2026`. Done by hand rather than with `toLocaleDateString`, so the line
 *  reads the same in every browser locale and time zone (a UTC date parsed as local time can land on
 *  the previous day). Anything that is not a full date is returned as it is. */
export function formatReleaseDate(id: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(id)
  if (!m) return id
  const month = MONTHS[Number(m[2]) - 1]
  return month ? `${Number(m[3])} ${month} ${m[1]}` : id
}

/** The dataset card's annotation-quality section, at the release the export was made from. */
export function qualitySectionUrl(core: Core): string {
  const card = core.release.dataset_url.replace('/tree/', '/blob/').replace(/\/$/, '')
  return `${card}/README.md#annotation-quality`
}

type NavKey = 'matrix' | 'techniques' | 'docs' | 'verify'
const NAV: { key: NavKey; href: string; label: string }[] = [
  { key: 'matrix', href: '#/', label: 'Models' },
  { key: 'techniques', href: '#/techniques', label: 'Techniques' },
  { key: 'docs', href: '#/docs', label: 'Documents' },
  { key: 'verify', href: '#/verify', label: 'Spot-check' },
]

// --- the website's header ribbon ------------------------------------------------------------------
// A React rendering of the header the website's nav.js builds (same items, classes, labels, icons and
// keyboard behaviour), so the explorer reads as one more page of the site. Site pages are linked
// absolutely; in "Use the data" the entry for this explorer is marked as the current site instead of
// linking away.

const SITE_PAGES = [
  { href: `${PROJECT_URL}why.html`, label: 'Why Stack?' },
  { href: `${PROJECT_URL}stack.html`, label: 'Explore the stack' },
]
const SITE_TEAM = { href: `${PROJECT_URL}team.html`, label: 'Team' }
const DATA_LINKS = [
  { href: 'https://huggingface.co/datasets/thesafetystack/the-safety-stack', label: 'Dataset on Hugging Face' },
  { href: DATA_REPO_URL, label: 'Taxonomies on GitHub' },
  { href: 'https://github.com/thesafetystack/the-safety-stack-pipeline', label: 'Pipeline code on GitHub' },
]
/** The explorer's own entry in the replicated "Use the data" menu (marked as the current site). */
const SELF_LABEL = TOOL_NAME

type Mode = 'light' | 'dark'
const THEME_KEY = 'tss-theme'

function currentMode(): Mode {
  const t = document.documentElement.getAttribute('data-theme')
  if (t === 'dark' || t === 'light') return t
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** Both `theme-color` metas follow the scheme in force, as the site does (nav.js syncThemeColor):
 *  the value is the page background token, read back from the stylesheet. */
function syncThemeColor(): void {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()
  if (!bg) return
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute('content', bg))
}

/** The scheme in force and a toggle. With no stored choice the OS preference rules and is followed
 *  live; a toggle stores the choice under the site's key. Renders as light outside a browser. */
function useTheme(): [Mode, () => void] {
  const [mode, setMode] = useState<Mode>('light')
  useEffect(() => {
    setMode(currentMode())
    syncThemeColor()
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    const onChange = () => {
      if (!document.documentElement.getAttribute('data-theme')) {
        setMode(currentMode())
        syncThemeColor()
      }
    }
    mq?.addEventListener?.('change', onChange)
    return () => mq?.removeEventListener?.('change', onChange)
  }, [])
  const toggle = () => {
    const next: Mode = currentMode() === 'dark' ? 'light' : 'dark'
    document.documentElement.setAttribute('data-theme', next)
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // storage blocked: the choice lasts for this page only
    }
    setMode(next)
    syncThemeColor()
  }
  return [mode, toggle]
}

function Logo() {
  return (
    <svg width="18" height="18" viewBox="0 0 64 64" aria-hidden="true">
      <polygon className="site-logo-lower" points="4,38 32,24 60,38 32,52" />
      <polygon className="site-logo-upper" points="4,28 32,14 60,28 32,42" />
      <line className="site-logo-mast" x1="32" y1="4" x2="32" y2="60" strokeWidth="3.4" strokeLinecap="round" />
    </svg>
  )
}

function ThemeButton({ mode, onToggle }: { mode: Mode; onToggle: () => void }) {
  const label = mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
  const svg = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const
  return (
    <button type="button" className="site-theme-btn" aria-label={label} title={label} onClick={onToggle}>
      {mode === 'dark' ? (
        <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" {...svg}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" {...svg}>
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
        </svg>
      )}
    </button>
  )
}

function DataLinks({ onPick }: { onPick?: () => void }) {
  return (
    <>
      <li>
        <a href="#/" className="site-nav-self" aria-current="true" title="You are here" onClick={onPick}>
          {SELF_LABEL}
        </a>
      </li>
      {DATA_LINKS.map((l) => (
        <li key={l.href}>
          <a href={l.href} target="_blank" rel="noopener" onClick={onPick}>
            {l.label}
          </a>
        </li>
      ))}
    </>
  )
}

type Open = 'data' | 'menu' | null

/** The site's ribbon: brand, page links, the "Use the data" dropdown and the theme button; below
 *  760px the theme button and a "Menu" button that opens a full-width panel. The dropdown opens on
 *  hover, focus and click; Escape closes either and returns focus to its button; a pointer press
 *  outside closes them (nav.js:460-514). */
export function SiteRibbon() {
  const [mode, toggle] = useTheme()
  const [open, setOpen] = useState<Open>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tap = useRef<{ touch: boolean; wasOpen: boolean } | null>(null)
  const dataBtn = useRef<HTMLButtonElement>(null)
  /** Set while Escape hands focus back to the "Use the data" button, so that focus does not reopen
   *  the dropdown it just closed. */
  const refocusing = useRef(false)
  const menuBtn = useRef<HTMLButtonElement>(null)

  const set = (next: Open) => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    setOpen(next)
  }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      const trigger = open === 'data' ? dataBtn.current : menuBtn.current
      setOpen(null)
      refocusing.current = true
      trigger?.focus()
      refocusing.current = false
    }
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null
      if (!t?.closest?.('[data-navbox]')) setOpen(null)
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open])

  useEffect(() => () => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
  }, [])

  return (
    <div className="site-ribbon">
      <a href={PROJECT_URL} className="site-brand">
        <Logo />
        {PROJECT_NAME}
      </a>
      <nav className="site-nav-wide" aria-label="Primary">
        {SITE_PAGES.map((p) => (
          <a key={p.href} href={p.href}>
            {p.label}
          </a>
        ))}
        <div
          className={`site-nav-item${open === 'data' ? ' open' : ''}`}
          data-navbox="r-data"
          onMouseEnter={() => {
            if (!tap.current?.touch) set('data')
          }}
          onMouseLeave={() => {
            closeTimer.current = setTimeout(() => setOpen((o) => (o === 'data' ? null : o)), 160)
          }}
          onFocus={() => {
            if (!refocusing.current) set('data')
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen((o) => (o === 'data' ? null : o))
          }}
        >
          <button
            ref={dataBtn}
            type="button"
            aria-expanded={open === 'data'}
            onPointerDown={(e) => {
              tap.current = { touch: e.pointerType === 'touch' || e.pointerType === 'pen', wasOpen: open === 'data' }
            }}
            onClick={() => {
              const wasOpen = tap.current ? tap.current.wasOpen : open === 'data'
              set(wasOpen ? null : 'data')
              tap.current = null
            }}
          >
            Use the data
            <span aria-hidden="true" className="site-nav-caret">
              ▾
            </span>
          </button>
          <ul className="site-nav-drop">
            <DataLinks onPick={() => setOpen(null)} />
          </ul>
        </div>
        <a href={SITE_TEAM.href}>{SITE_TEAM.label}</a>
        <ThemeButton mode={mode} onToggle={toggle} />
      </nav>
      <div className={`site-nav-narrow${open === 'menu' ? ' open' : ''}`} data-navbox="r-menu">
        <ThemeButton mode={mode} onToggle={toggle} />
        <button
          ref={menuBtn}
          type="button"
          className="site-menu-btn"
          aria-expanded={open === 'menu'}
          aria-controls="site-mobile-menu"
          onClick={() => set(open === 'menu' ? null : 'menu')}
        >
          Menu
        </button>
        <div id="site-mobile-menu" className="site-menu-panel">
          {SITE_PAGES.map((p) => (
            <p key={p.href}>
              <a href={p.href}>{p.label}</a>
            </p>
          ))}
          <p className="label">Use the data</p>
          <ul>
            <DataLinks onPick={() => setOpen(null)} />
          </ul>
          <p>
            <a href={SITE_TEAM.href}>{SITE_TEAM.label}</a>
          </p>
        </div>
      </div>
    </div>
  )
}

/** In embedded mode, the theme follows `postMessage` messages `{type: "tss-theme", theme}` from the
 *  allowed origins only (embed.ts); applied, never stored. Nothing is sent back. */
function useEmbedTheme(embedded: boolean): void {
  useEffect(() => {
    if (!embedded) return
    const onMessage = (e: MessageEvent) => {
      if (!isAllowedOrigin(e.origin)) return
      const theme = themeFromMessage(e.data)
      if (!theme) return
      document.documentElement.setAttribute('data-theme', theme)
      syncThemeColor()
    }
    syncThemeColor()
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [embedded])
}

/** One banner landmark: the website ribbon (fixed at the top; left out in embedded mode), then the
 *  explorer's own second-level bar, built like the ribbon (same background, bottom rule, menu type and
 *  active-item underline). Its contents sit on the page's content column (`.xbar-in`, the same width,
 *  centring and gutters as `.page`): the tool name with the "prototype" status label at the column's
 *  left edge, the four views ending at its right edge. */
export function SiteHeader({ route }: { route: Route }) {
  const embedded = isEmbedded()
  useEmbedTheme(embedded)
  return (
    <header className="site-header">
      {embedded ? null : <SiteRibbon />}
      <div className="xbar">
        <div className="xbar-in">
          <p className="toolname">
            <a href="#/">{TOOL_NAME}</a> <span className="prototype">prototype</span>
          </p>
          <nav className="xnav" aria-label="Explorer views">
            {NAV.map((n) => (
              <a key={n.key} href={n.href} aria-current={route.view === n.key ? 'page' : undefined}>
                {n.label}
              </a>
            ))}
          </nav>
        </div>
      </div>
    </header>
  )
}

/** `Data: release 2026-11-22 (22 Nov 2026) · 43,826 documents · models catalogue 1.1.0 ·
 *  organisations 0.2.2 · dataset`: the first line of the page footer, on every view. The data
 *  attributes are hooks for automated checks. */
export function DataLine({ core }: { core: Core }) {
  const r = core.release
  return (
    <p
      className="dataline"
      data-release={r.tag}
      data-documents={r.documents}
      data-models-version={r.taxonomies.models}
      data-orgs-version={r.taxonomies.orgs}
    >
      Data: release {r.id} ({formatReleaseDate(r.id)}) · {r.documents.toLocaleString('en')} documents ·
      models catalogue {r.taxonomies.models} · organisations {r.taxonomies.orgs} ·{' '}
      <a href={r.dataset_url} {...externalLinkProps()}>
        dataset
      </a>
    </p>
  )
}

/** `Techniques taxonomy 1.1.0 · technique grouping 0.2.0-draft (draft; not reviewed by a person)`: the
 *  footer's second provenance line, on the views that show technique data (it comes from
 *  techniques.json, the technique view's own file). The data attributes are hooks for automated checks. */
export function TechniquesLine({ techniques }: { techniques: Techniques }) {
  const g = techniques.grouping
  return (
    <p className="dataline tdataline" data-techniques-version={techniques.taxonomy.version} data-grouping-version={g.version}>
      Techniques taxonomy {techniques.taxonomy.version} · technique grouping {g.version} ({g.status ?? 'no status'}; not
      reviewed by a person)
    </p>
  )
}

/** Routes whose pages show technique data (the technique view; a document page's technique section). */
export function showsTechniques(route: Route): boolean {
  return route.view === 'techniques' || route.view === 'doc'
}

/** Loads techniques.json (cached by techApi, so no second request on a view that loaded it) and
 *  renders its line; nothing while loading or when the file cannot be loaded (the view says so). */
function LoadedTechniquesLine() {
  const [t, setT] = useState<Techniques | null>(null)
  useEffect(() => {
    let live = true
    loadTechniques().then(
      (x) => live && setT(x),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [])
  return t ? <TechniquesLine techniques={t} /> : null
}

/** Who labelled the documents and where to check them: one item of a view's "How to read this". */
export function LabelsNote({ core }: { core: Core }) {
  const annotator = core.release.annotator
  return (
    <>
      The labels are a language model’s readings
      {annotator ? (
        <>
          {' '}
          (<code>{annotator}</code>; a few documents carry stand-in annotations by another model)
        </>
      ) : null}
      : what a document says, not whether it is true. How far they agree with independent judges:{' '}
      <a href={qualitySectionUrl(core)} {...externalLinkProps()}>
        annotation quality
      </a>{' '}
      on the dataset card; to read them document by document, use the <a href="#/verify">Spot-check</a> page.
    </>
  )
}

/** The section below a view's table or list: how to read it, as a short list. */
export function HowToRead({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  return (
    <section className="howto" aria-labelledby="howto-h">
      <h2 id="howto-h">How to read this</h2>
      <ul>{children}</ul>
      {extra}
    </section>
  )
}

/** The page footer: first the provenance lines (the data line on every view; the techniques line
 *  where technique data is shown), then the site's footer (its licence line and links) with what the
 *  explorer adds: the dataset at this release, the data repository, where to report errors, and the
 *  licence of the annotations as the dataset card states it. */
export function SiteFooter({ core, route, techniques }: { core: Core; route?: Route; techniques?: Techniques }) {
  const ext = externalLinkProps()
  const tech = route !== undefined && showsTechniques(route)
  return (
    <footer className="site-footer xfoot" aria-label="Site footer">
      <div className="xprov">
        <DataLine core={core} />
        {techniques ? <TechniquesLine techniques={techniques} /> : tech ? <LoadedTechniquesLine /> : null}
      </div>
      <div>
        <a href={PROJECT_URL} {...ext}>{PROJECT_NAME}</a> · Data &amp; taxonomies:{' '}
        <a href={`${DATA_REPO_URL}/blob/main/LICENSE`} {...ext}>CC0 1.0</a> · Pipeline code:{' '}
        <a href="https://github.com/thesafetystack/the-safety-stack-pipeline/blob/main/LICENSE" {...ext}>MIT</a>
      </div>
      <div className="site-footer-links">
        <a href={core.release.dataset_url} {...ext}>dataset</a>
        <a href={DATA_REPO_URL} {...ext}>data repository</a>
        <a href={ISSUE_FORMS_URL} {...ext}>Corrections</a>
        <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        <a href={SITE_TEAM.href} {...ext}>Team</a>
      </div>
      <p className="xfoot-note">
        Errors, missing works or takedowns: the <a href={ISSUE_FORMS_URL} {...ext}>issue forms</a> of the data
        repository, or <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. The annotations are
        released under CC0 1.0; titles, bibliographic records and quoted excerpts are not licensed by
        the project and remain their owners’.
      </p>
    </footer>
  )
}
