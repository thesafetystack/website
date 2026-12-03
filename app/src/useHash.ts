// Hand-rolled hash routing (strata precedent: demos/strata/app/src/App.tsx). All the routes are
// declared here, and the one history mechanism a view adds on top of them: a cell drawer's own
// history entry (`useDrawerHistory`).

import { useCallback, useEffect, useRef, useState } from 'react'

const DEFAULT_HASH = '#/'

export function useHash(): string {
  // `window` is guarded because the smoke tests render pages through `renderToStaticMarkup`, where
  // there is no DOM and reading `window.location` in the state initialiser throws. The effect below
  // only ever runs in a browser, so the guard is on the initialiser and the subscription, not on
  // the handler.
  const [h, setH] = useState(() =>
    typeof window === 'undefined' ? DEFAULT_HASH : window.location.hash || DEFAULT_HASH,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const on = () => setH(window.location.hash || DEFAULT_HASH)
    window.addEventListener('hashchange', on)
    on() // the hash can have changed between the initialiser and the subscription
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return h
}

export type Route =
  | { view: 'matrix' }
  | { view: 'docs' }
  | { view: 'doc'; id: string }
  | { view: 'model'; id: string }
  | { view: 'org'; slug: string }
  | { view: 'person'; name: string }
  | { view: 'verify' }
  | { view: 'techniques' }
  /** anything else — rendered as a notice, NOT silently redirected to the docs list, which is how
   *  a typo used to look like a working page */
  | { view: 'notfound'; hash: string }

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/')
  const view = parts[0] ?? ''
  // Author names are the raw metadata strings and can contain anything, including a slash; take
  // the whole tail and decode it once. Node ids and org slugs are slugs, so parts[1] is enough.
  const tail = decodeURIComponent(parts.slice(1).join('/'))
  switch (view) {
    case '':
      return { view: 'matrix' }
    case 'docs':
      return { view: 'docs' }
    case 'techniques':
      return { view: 'techniques' }
    case 'verify':
      // Deliberately ignores the tail. The /verify sampler keeps its state in PATH SEGMENTS after
      // the route — `#/verify/s=8k1;f=not_found;m=3` (sampler.ts) — because a `?query` inside the
      // hash would be split on `/` here and read as an unknown route. That is a coupling: if this
      // case ever starts reading parts[1], every shared sampler link becomes a not-found.
      return { view: 'verify' }
    case 'doc':
      return parts[1] ? { view: 'doc', id: decodeURIComponent(parts[1]) } : { view: 'notfound', hash }
    case 'model':
      return parts[1] ? { view: 'model', id: decodeURIComponent(parts[1]) } : { view: 'notfound', hash }
    case 'org':
      return parts[1] ? { view: 'org', slug: decodeURIComponent(parts[1]) } : { view: 'notfound', hash }
    case 'person':
      return tail ? { view: 'person', name: tail } : { view: 'notfound', hash }
    default:
      return { view: 'notfound', hash }
  }
}

/** Which data files a route needs before it can render anything.
 *
 *  `#/doc/:id` deliberately does NOT wait for the document rows (`docs/<k>.json`): a deep link to one
 *  document needs core.json plus its own detail bucket, and blocking it on the whole-corpus chunks
 *  adds the download of every other document's row to the first paint of the one asked for.
 *  `#/verify` renders its tables from verify.json first and loads the rows for its sampler itself. */
export function routeNeeds(route: Route): { docs: boolean; verify: boolean } {
  switch (route.view) {
    case 'doc':
    case 'notfound':
      return { docs: false, verify: false }
    case 'verify':
      return { docs: false, verify: true }
    default:
      return { docs: true, verify: false }
  }
}

// --- a drawer's history entry ---------------------------------------------------------------------------
// Opening a cell drawer (the matrix, the technique view) pushes one history entry with the same URL,
// so the browser's Back closes the drawer and leaves the view as it was (axis, lens, expansion: the
// view stays mounted, only `popstate` fires, no `hashchange`). The Close button and Escape go back
// through the same entry, so all three do the same thing. Switching to another cell while the drawer
// is open adds no further entry. The selection itself is not stored in the entry: a reload, or a
// return from a page opened out of the drawer, comes up without the drawer.

const DRAWER_KEY = 'explorerDrawer'

/** The part of `window.history` the drawer entry needs (a fake in the tests). */
export interface HistoryLike {
  readonly state: unknown
  pushState(data: unknown, unused: string): void
  back(): void
}

export interface DrawerHistory {
  /** the drawer opened: push its entry, unless it already has one */
  open(): void
  /** the drawer closes from the page (Close, Escape, a control that drops the selection): leave its
   *  entry with `back()` when that entry is the current one */
  close(): void
  /** a `popstate` arrived: true when it left the drawer's entry (the drawer must close) */
  popped(): boolean
  readonly hasEntry: boolean
}

let drawerSerial = 0

function entryToken(state: unknown): unknown {
  return state !== null && typeof state === 'object' ? (state as Record<string, unknown>)[DRAWER_KEY] : undefined
}

export function createDrawerHistory(history: HistoryLike): DrawerHistory {
  let token: string | null = null
  return {
    open() {
      if (token !== null) return
      token = `d${++drawerSerial}`
      const base = history.state !== null && typeof history.state === 'object' ? history.state : {}
      history.pushState({ ...base, [DRAWER_KEY]: token }, '')
    },
    close() {
      if (token === null) return
      const mine = entryToken(history.state) === token
      token = null
      if (mine) history.back()
    },
    popped() {
      if (token === null || entryToken(history.state) === token) return false
      token = null
      return true
    },
    get hasEntry() {
      return token !== null
    },
  }
}

/** The selected cell of a view's drawer, with its history entry: `[selection, open, close]`. Outside
 *  a browser (the render tests) it is plain state. */
export function useDrawerHistory<T>(initial: T | null = null): [T | null, (sel: T) => void, () => void] {
  const [sel, setSel] = useState<T | null>(initial)
  const ctl = useRef<DrawerHistory | null>(null)
  if (ctl.current === null && typeof window !== 'undefined') ctl.current = createDrawerHistory(window.history)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPop = () => {
      if (ctl.current?.popped()) setSel(null)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const open = useCallback((next: T) => {
    ctl.current?.open()
    setSel(next)
  }, [])
  const close = useCallback(() => {
    ctl.current?.close()
    setSel(null)
  }, [])

  const isOpen = sel !== null
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return
    const onKey = (e: KeyboardEvent) => {
      // The site ribbon's menus take Escape first (capture phase) while one is open.
      if (e.key !== 'Escape' || e.defaultPrevented) return
      close()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [isOpen, close])

  return [sel, open, close]
}
