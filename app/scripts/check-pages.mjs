#!/usr/bin/env node
// Page-level check of the production build: every route, light and dark, wide and phone, in headless
// Chromium, against expected values computed from the public dataset release.
//
//   node scripts/check-pages.mjs --expected expected-pages.json [--out DIR] [--base URL] [--only NAME,...]
//                                [--axe path/to/axe.min.js]
//
// The expected file is written by `export/check_data.py --pages FILE`, which computes it from the
// release's parquet files and never reads the explorer's own data. Without `--base` the script serves
// `app/dist` itself (`vite preview` on a free port, stopped at the end) and refuses a server that is
// not serving this checkout's build. It builds nothing: build first (`pnpm build`), with the full data
// in `app/public/data`.
//
// What it checks (each prints `PASS|FAIL name: detail`; any FAIL makes the exit code 1):
//   load:<route>      console errors and warnings, uncaught errors, failed requests, HTTP >= 400,
//                     requests to any host but the page's own, the not-found view where (and only
//                     where) one is expected, the page title pattern
//   scroll:<route>    no horizontal page scroll at 390 px (scroll containers inside the page are fine)
//   provenance:<route> the data line with the release, document count and taxonomy versions; the
//                     project link; on the matrix the note about unverified labels and empty cells
//   axe:<route>       axe-core (WCAG 2.0/2.1/2.2 A and AA, best practice, target-size); FAIL on
//                     color-contrast only, every other violation is listed with its node count
//   theme, nojs, head the theme toggle (switches, survives a reload), the <noscript> message, head tags
//   matrix_*, documents, models, orgs, drawer   the rendered numbers against the expected file
//   tech_cells, tech_columns, tech_labels, tech_union, tech_documents, tech_drawer, wording:techniques
//                     the same for the technique matrix (`#/techniques`) and the documents' technique
//                     section; row labels against the grouping file in `export/`
//   timing, timing:techniques, deploy   timings and downloaded bytes (reported, never failed) and the
//                     size of the deployment
//   build             the server served one build from start to end (a rebuild mid-run voids the run)
//
// `--only` takes route names and check groups (routes, theme, nojs, head, numbers, drawer, timing,
// deploy, tech = every technique check but the routes); `--help` lists them. Selectors use data
// attributes and roles only: class names and layout are free to change.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TIMEOUT = 60_000

const PHONE_WIDTH = 390
const VARIANTS = [
  { width: 1280, height: 900, mobile: false },
  { width: PHONE_WIDTH, height: 844, mobile: true },
].flatMap((v) => ['light', 'dark'].map((scheme) => ({ ...v, scheme, key: `${v.width}-${scheme}` })))

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'best-practice']
const FAIL_AXE = new Set(['color-contrast', 'target-size'])
const GROUPS = ['routes', 'theme', 'nojs', 'head', 'numbers', 'drawer', 'timing', 'deploy', 'tech', 'back', 'layout', 'embed']
const ROLE_NAMES = ['mentioned', 'cited_work', 'discussed', 'usage_experience', 'built_on', 'instrument', 'modified', 'evaluated_behavioral', 'analyzed_internals', 'introduced']
const MAX_FILES = 20_000
const MAX_FILE_BYTES = 25 * 1024 * 1024
const SITE_URL = 'https://thesafetystack.ai/'

// --- the matrices and the routes ---------------------------------------------------------------------

/** The matrix views. Each cell is `[data-row][data-col][data-count]`, each row header
 *  `th[data-row][data-total]` (plus `data-row-level` where one id can name rows at two levels) with a
 *  `button[aria-expanded]` toggle when it has children. `switches` maps a table attribute
 *  (`data-<attr>`) and its values to the label of the button that selects it (the first value is the
 *  default). Another matrix is one more entry here, its expected cells in CELL_CHECKS and its routes
 *  in routeTable(). */
const MATRICES = {
  models: {
    hash: '#/',
    table: 'table[data-axis]',
    switches: { axis: { roles: 'roles', doctypes: 'document types', orgs: 'organisations' } },
    subtree: (core, id) => descendants(id, Object.values(core.vocab).map((v) => [v.id, v.parent])),
  },
  techniques: {
    hash: '#/techniques',
    table: 'table[data-view="techniques"]',
    switches: {
      level: { groups: /^\d+ groups$/, families: /^\d+ families$/ },
      columns: { families: 'Model families', makers: 'Makers' },
      rule: { any: 'Any role', used: 'Used in own work' },
    },
    emptyText: 'no documents were found in this release',
  },
}

/** Which expected cells are read where. `cells(exp)` lists them; `read(c, ctx)` says, for one, its row
 *  (and row level), column, the expected count and totals, the switch state the page must be in, and
 *  the rows to expand first (root first). */
const CELL_CHECKS = [
  ...[
    ['matrix_roles', 'roles', 'role'],
    ['matrix_doc_types', 'doctypes', 'column'],
    ['matrix_orgs', 'orgs', 'column'],
  ].map(([key, axis, col]) => ({
    key,
    matrix: 'models',
    cells: (exp) => exp[key] ?? [],
    read: (c, ctx) => ({
      row: c.node_id,
      col: c[col],
      want: c.documents,
      rowTotal: c.row_total,
      state: { axis },
      ancestors: modelAncestors(ctx.core, c.node_id),
    }),
  })),
  {
    key: 'tech_cells',
    matrix: 'techniques',
    cells: (exp) => exp.tech_cells ?? [],
    read: (c) => ({
      row: c.row,
      level: c.level,
      col: c.col,
      want: c.documents,
      rowTotal: c.row_total,
      colTotal: c.col_total,
      // Family rows are top-level rows of the families level; kind, group and technique rows are read
      // on the groups level, a technique row under its expanded group.
      state: { level: c.level === 'family' ? 'families' : 'groups', columns: c.columns, rule: c.rule },
      ancestors: c.level === 'technique' ? [{ id: c.group, level: 'group' }] : [],
      tag: `${c.level} ${c.rule}/${c.columns}`,
    }),
  },
]

const READY = {
  matrix: 'table[data-axis] th[data-row]',
  techniques: 'table[data-view="techniques"] th[data-row]',
  techSection: '[data-tech-section][data-state="ok"]',
  docs: ['[data-matching]', '[data-doc-row]'],
  doc: '[data-doc-id]',
  model: '[data-node][data-total]:not(tr)',
  org: '[data-org][data-total]',
  person: '[data-person][data-total]',
  verify: '[data-flag-kind]',
  notfound: '[data-notfound]',
  techLine: 'footer [data-techniques-version]',
}

/** Every route the sweep loads, by direct navigation. `ready` is what must be on the page before it
 *  counts as rendered; `notFound` routes must show the not-found view, all others must not; `action`
 *  is done after the load (the axis, lens and drawer are component state, not part of the URL); `nav`
 *  is the view-menu item that must be current (none on pages of no view); `techLine` routes carry the
 *  techniques provenance line in the footer. */
function routeTable(exp, person) {
  const docs = exp.documents
  const many = [...docs].sort((a, b) => b.rows.length - a.rows.length)[0]
  const standIn = docs.find((d) => d.provenance !== 'pipeline')
  const rejectedOnly = docs.find((d) => d.rows.length === 0 && d.zero.length > 0)
  const leaf = exp.models.find((m) => m.level === 'leaf')
  const m = MATRICES.models
  const t = MATRICES.techniques
  const nf = { ready: READY.notfound, notFound: true }
  const mm = { hash: m.hash, ready: READY.matrix, matrix: 'models', nav: '#/' }
  const tm = { hash: t.hash, ready: [READY.techniques, READY.techLine], matrix: 'techniques', nav: '#/techniques', techLine: true }
  const doc = (id) => ({ hash: `#/doc/${id}`, ready: [READY.doc, READY.techLine], techLine: true })
  const openGroup = (exp.tech_cells ?? []).find((c) => c.level === 'technique')?.group
  const techDoc = [...(exp.tech_documents ?? [])].sort((a, b) => b.rows.length - a.rows.length)[0]
  return [
    { name: 'models', ...mm },
    { name: 'models-doctypes', ...mm, action: { set: ['models', 'axis', 'doctypes'] } },
    { name: 'models-orgs', ...mm, action: { set: ['models', 'axis', 'orgs'] } },
    { name: 'models-rolemix', ...mm, action: { lens: 'role mix' } },
    { name: 'models-drawer', ...mm, action: { drawer: true } },
    exp.tech_cells && { name: 'techniques', ...tm },
    exp.tech_cells && { name: 'techniques-families', ...tm, action: { set: ['techniques', 'level', 'families'] } },
    openGroup && { name: 'techniques-expanded', ...tm, action: { expand: { id: openGroup, level: 'group' } } },
    exp.tech_cells && { name: 'techniques-makers', ...tm, action: { set: ['techniques', 'columns', 'makers'] } },
    exp.tech_cells && { name: 'techniques-used', ...tm, action: { set: ['techniques', 'rule', 'used'] } },
    exp.tech_cells && { name: 'techniques-drawer', ...tm, action: { drawer: true } },
    techDoc && { name: 'doc-techniques', ...doc(techDoc.doc_id), action: { section: true } },
    { name: 'docs', hash: '#/docs', ready: READY.docs, nav: '#/docs' },
    { name: 'docs-search', hash: '#/docs', ready: READY.docs, nav: '#/docs', action: { search: many.title, doc: many.doc_id } },
    { name: 'doc-many', ...doc(many.doc_id) },
    standIn && { name: 'doc-stand-in', ...doc(standIn.doc_id) },
    rejectedOnly && { name: 'doc-rejected-only', ...doc(rejectedOnly.doc_id) },
    { name: 'doc-missing', hash: '#/doc/szzzzzzzzzzzz', ...nf },
    { name: 'doc-malformed', hash: '#/doc/x', ...nf },
    { name: 'model-gpt', hash: '#/model/gpt', ready: READY.model },
    { name: 'model-leaf', hash: `#/model/${encodeURIComponent(leaf.node_id)}`, ready: READY.model },
    { name: 'model-missing', hash: '#/model/no-such-model', ...nf },
    { name: 'org-openai', hash: '#/org/openai', ready: READY.org },
    { name: 'org-deepmind', hash: '#/org/deepmind', ready: READY.org },
    { name: 'org-unattributed', hash: '#/org/unattributed', ready: READY.org },
    { name: 'org-missing', hash: '#/org/no-such-org', ...nf },
    person && { name: 'person', hash: `#/person/${encodeURIComponent(person)}`, ready: READY.person },
    { name: 'person-missing', hash: `#/person/${encodeURIComponent('No Such Person 123')}`, ...nf },
    { name: 'verify', hash: '#/verify', ready: [READY.verify, '[data-matching]'], nav: '#/verify' },
    { name: 'unknown-route', hash: '#/nonsense', ...nf },
  ].filter(Boolean)
}

// --- small helpers -----------------------------------------------------------------------------------

/** The model-matrix rows above a catalogue node, root first. */
const modelAncestors = (core, id) => chain(id, (n) => core.vocab[n]?.parent ?? null).map((a) => ({ id: a }))

function chain(id, parentOf) {
  const out = []
  for (let n = parentOf(id); n; n = parentOf(n)) out.unshift(n)
  return out
}

function descendants(id, pairs) {
  const kids = new Map()
  for (const [n, p] of pairs) if (p) kids.set(p, [...(kids.get(p) ?? []), n])
  const out = new Set([id])
  for (const n of out) for (const k of kids.get(n) ?? []) out.add(k)
  return out
}

/** An attribute value as a quoted CSS string. */
const q = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`

/** A row header by id and, where ids repeat across levels, by level. */
const rowSel = (id, level) => `th[data-row=${q(id)}]${level ? `[data-row-level=${q(level)}]` : ''}`

/** The technique grouping as the repository ships it (`export/technique-groups-<version>.yaml`): the
 *  short labels of families and groups, which family a group is in, which group a technique is in.
 *  Read line by line (the file is flat YAML of a fixed shape), so the check needs no YAML library. */
function readGrouping(version) {
  const text = readFileSync(join(APP, '..', 'export', `technique-groups-${version}.yaml`), 'utf-8')
  const unquote = (s) => (/^'.*'$/.test(s) ? s.slice(1, -1).replace(/''/g, "'") : /^".*"$/.test(s) ? JSON.parse(s) : s)
  const g = { families: new Map(), groups: new Map(), techGroup: new Map() }
  let section = null
  let cur = null
  for (const line of text.split('\n')) {
    const top = /^([a-z_]+):/.exec(line)
    if (top) {
      section = top[1]
      cur = null
    } else if (section === 'assignments') {
      const m = /^ {2}([^:\s]+):\s*(\S+)\s*$/.exec(line)
      if (m) g.techGroup.set(m[1], m[2])
    } else if (section === 'families' || section === 'groups') {
      const id = /^- id:\s*(\S+)/.exec(line)
      const kv = /^ {2}(family|kind|short):\s*(.+?)\s*$/.exec(line)
      if (id) g[section].set(id[1], (cur = { id: id[1] }))
      else if (kv && cur) cur[kv[1]] = unquote(kv[2])
    }
  }
  return g
}

/** The techniques a technique-matrix row stands for. */
function techMembers(g, level, id) {
  const groupOk = (gid) => {
    const gr = g.groups.get(gid)
    if (level === 'group') return gid === id
    if (level === 'family') return gr?.family === id
    return gr?.kind === id
  }
  if (level === 'technique') return new Set([id])
  return new Set([...g.techGroup].filter(([, gid]) => groupOk(gid)).map(([t]) => t))
}

/** `3.5k` for 3,456, `22k` for 22,480 (the matrix's abbreviation): is `text` a correct rounding of n? */
function textMatchesCount(text, n) {
  const m = /^(\d+(?:\.\d+)?)(k?)$/.exec(text.replace(/,/g, ''))
  if (!m) return false
  if (!m[2]) return Number(m[1]) === n
  const decimals = m[1].split('.')[1]?.length ?? 0
  return Math.abs(n / 1000 - Number(m[1])) <= 0.5 * 10 ** -decimals + 1e-9
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function parseArgs(argv) {
  const args = { base: null, out: join(tmpdir(), 'check-pages'), only: null, expected: null, axe: null }
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=')
    if (flag === '--help' || flag === '-h') {
      args.help = true
      continue
    }
    const value = inline ?? argv[++i]
    if (flag === '--base') args.base = value.replace(/\/$/, '')
    else if (flag === '--out') args.out = resolve(value)
    else if (flag === '--only') args.only = new Set(value.split(','))
    else if (flag === '--expected') args.expected = resolve(value)
    else if (flag === '--axe') args.axe = resolve(value)
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  return args
}

/** The results: one line per check on stdout, everything in the report. */
class Checks {
  constructor() {
    this.list = []
  }
  add(name, ok, detail, data) {
    this.list.push({ name, ok, detail, data })
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`)
    return ok
  }
  get failed() {
    return this.list.filter((c) => !c.ok)
  }
}

/** Up to `n` items, and how many more. */
function some(items, n = 3) {
  return items.slice(0, n).join('; ') + (items.length > n ? `; … ${items.length - n} more` : '')
}

// --- the server --------------------------------------------------------------------------------------

function localBundle() {
  const html = readFileSync(join(APP, 'dist', 'index.html'), 'utf-8')
  return /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html)?.[1] ?? null
}

async function servedBundle(base) {
  const html = await (await fetch(base, { signal: AbortSignal.timeout(5_000) })).text()
  return /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html)?.[1] ?? null
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.on('error', rej)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
  })
}

async function waitForServer(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok) return
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`no server at ${url} after ${timeoutMs}ms`)
}

/** `vite preview` on `app/dist`; a server that is not serving this checkout's bundle is an error (a
 *  lost race for the port would otherwise check somebody else's build). */
async function startPreview() {
  if (!existsSync(join(APP, 'dist', 'index.html'))) throw new Error('no app/dist — build first (this script does not build)')
  const port = await freePort()
  const proc = spawn(
    process.execPath,
    [join(APP, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(port), '--strictPort'],
    { cwd: APP, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  proc.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`))
  const stop = () => proc.exitCode === null && proc.kill('SIGTERM')
  const base = `http://localhost:${port}`
  try {
    await waitForServer(base)
    const got = await servedBundle(base)
    if (got !== localBundle()) throw new Error(`${base} serves ${got}, this checkout built ${localBundle()}`)
  } catch (err) {
    stop()
    throw err
  }
  return { base, stop }
}

function loadAxe(path) {
  try {
    const file = path ?? createRequire(join(APP, 'package.json')).resolve('axe-core/axe.min.js')
    return { source: readFileSync(file, 'utf-8'), from: path ? 'the --axe file' : 'app/node_modules' }
  } catch {
    return null
  }
}

// --- one page load -----------------------------------------------------------------------------------

async function newContext(browser, v, extra = {}) {
  const context = await browser.newContext({
    viewport: { width: v.width, height: v.height },
    isMobile: v.mobile,
    hasTouch: v.mobile,
    deviceScaleFactor: 1,
    colorScheme: v.scheme,
    ...extra,
  })
  // Room for every resource of a page in the Resource Timing buffer (see `pageHosts`).
  await context.addInitScript(() => performance.setResourceTimingBufferSize(100_000))
  return context
}

/** Hosts the page itself saw (navigation and Resource Timing). A second source next to Playwright's
 *  request events, which were seen to miss a cross-origin image in testing: a host check that can
 *  miss a request is not one. */
async function pageHosts(page) {
  const urls = await page.evaluate(() =>
    [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')].map((e) => e.name),
  )
  return urls.map((u) => new URL(u)).filter((u) => u.protocol === 'http:' || u.protocol === 'https:').map((u) => u.host)
}

/** Everything a page does on the console and the network, until `log.stop()`. */
function watch(page) {
  const log = { console: [], pageErrors: [], failed: [], http: [], hosts: {}, live: true }
  const on = (ev, fn) => page.on(ev, (x) => log.live && fn(x))
  on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && log.console.push(`${m.type()}: ${m.text()}`))
  on('pageerror', (e) => log.pageErrors.push(e.message.split('\n')[0]))
  on('requestfailed', (r) => log.failed.push(`${r.url()} (${r.failure()?.errorText})`))
  on('response', (r) => r.status() >= 400 && log.http.push(`${r.status()} ${r.url()}`))
  on('request', (r) => {
    const u = new URL(r.url())
    if (u.protocol === 'http:' || u.protocol === 'https:') log.hosts[u.host] = (log.hosts[u.host] ?? 0) + 1
  })
  log.stop = () => {
    log.live = false
  }
  return log
}

async function waitReady(page, ready) {
  for (const sel of [ready, '[data-release]'].flat()) await page.waitForSelector(sel, { state: 'attached', timeout: TIMEOUT })
}

/** Open `route` in a fresh page of `context`; returns the page (still open), its log and the time to
 *  the rendered content. A load that times out is returned with `error` set, not thrown. */
async function openRoute(context, base, route, before) {
  const page = await context.newPage()
  const log = watch(page)
  if (before) before(page)
  const t0 = Date.now()
  try {
    await page.goto(`${base}/${route.hash}`, { waitUntil: 'domcontentloaded', timeout: TIMEOUT })
    await waitReady(page, route.ready)
    log.ms = Date.now() - t0
    if (route.action) log.note = await act(page, route.action)
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
  } catch (err) {
    log.error = err.message.split('\n')[0]
  }
  return { page, log }
}

/** The after-load actions of the route table. Returns a short note, throws if the page did not react. */
async function act(page, a) {
  if (a.set) {
    const [matrix, attr, value] = a.set
    await switchTo(page, MATRICES[matrix], attr, value)
    return `${attr} ${value}`
  }
  if (a.lens) {
    await page.getByRole('button', { name: a.lens, exact: true }).click()
    await page.waitForSelector('table[data-lens="roles"]', { timeout: TIMEOUT })
    return 'role-mix lens'
  }
  if (a.expand) {
    await expandTo(page, [a.expand], null)
    return `${a.expand.level ?? 'row'} ${a.expand.id} expanded`
  }
  if (a.drawer) {
    const cell = page.locator('td[data-count]:not([data-count="0"])').first()
    const [row, level] = [await cell.getAttribute('data-row'), await cell.getAttribute('data-row-level')]
    await cell.click()
    const drawer = `[data-drawer][data-row=${q(row)}]${level ? `[data-row-level=${q(level)}]` : ''}`
    await page.waitForSelector(`${drawer} [data-doc-row]`, { timeout: TIMEOUT })
    return `drawer ${row} × ${await page.getAttribute(drawer, 'data-col')}`
  }
  if (a.section) {
    await page.locator('[data-tech-section]').scrollIntoViewIfNeeded()
    await page.waitForSelector(READY.techSection, { timeout: TIMEOUT })
    return 'technique section rendered'
  }
  if (a.search) {
    const before = await page.getAttribute('[data-matching]', 'data-matching')
    await page.getByRole('searchbox').first().fill(a.search)
    await page.waitForFunction(
      (prev) => document.querySelector('[data-matching]')?.getAttribute('data-matching') !== prev,
      before,
      { timeout: TIMEOUT },
    )
    const n = Number(await page.getAttribute('[data-matching]', 'data-matching'))
    const hit = (await page.locator(`[data-doc-row=${q(a.doc)}]`).count()) > 0
    if (!hit || n < 1) throw new Error(`search “${a.search}” shows ${n} matches without ${a.doc}`)
    return `search: ${n} of ${before} match, ${a.doc} listed`
  }
  throw new Error(`unknown action ${JSON.stringify(a)}`)
}

/** What one load shows, read in the page: provenance lines and where they sit, the wording blocks of
 *  the view and their place relative to its table, the view menu, the first grid row, the title. */
function readProvenance(page) {
  return page.evaluate((site) => {
    const main = document.querySelector('main')
    const mainBottom = main ? main.getBoundingClientRect().bottom : 0
    const lines = [...document.querySelectorAll('[data-release], [data-techniques-version]')].map((e) => ({
      kind: e.hasAttribute('data-release') ? 'data' : 'techniques',
      ...e.dataset,
      text: e.textContent,
      inFooter: !!e.closest('footer'),
      belowMain: e.getBoundingClientRect().top >= mainBottom - 1,
    }))
    const links = [...document.querySelectorAll('a')].filter((a) => a.href === site)
    const table = document.querySelector('main table[data-axis], main table[data-view]')
    // Text blocks of the view, each with its place relative to the matrix (or `null` without one).
    const blocks = main
      ? [...main.querySelectorAll('p, li, dd, h2, summary')]
          .filter((b) => !b.querySelector('p, li, dd'))
          .map((b) => ({
            text: b.textContent.replace(/\s+/g, ' ').trim(),
            place: table ? (b.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING ? 'above' : 'below') : null,
          }))
      : []
    const cellTexts = table
      ? [...table.querySelectorAll('thead th, tbody th, tbody td')].flatMap((c) => [
          c.textContent,
          ...[...c.querySelectorAll('[aria-label]')].map((b) => b.getAttribute('aria-label')),
        ])
      : []
    const firstRow = table?.querySelector('tbody tr')
    return {
      lines,
      projectLink: links.some((a) => /The Safety Stack/.test(`${a.textContent} ${a.getAttribute('aria-label') ?? ''}`)),
      blocks,
      cellTexts,
      mainText: main?.innerText ?? '',
      oldName: document.body.innerText.includes('Model explorer'),
      flagRows: [...document.querySelectorAll('[data-doc-row]')].filter((r) => r.textContent.includes('⚑')).length,
      gridY: firstRow ? Math.round(firstRow.getBoundingClientRect().top + window.scrollY) : null,
      notFound: !!document.querySelector('[data-notfound]'),
      errorState: !!document.querySelector('[role="alert"]'),
      title: document.title,
      scroll: { width: document.documentElement.scrollWidth, inner: window.innerWidth },
      menu: readMenu(),
    }

    /** The explorer's view menu, the bar holding it, and the site's own menu for comparison. */
    function readMenu() {
      const nav = document.querySelector('nav[aria-label="Explorer views"]')
      if (!nav) return null
      const box = (e) => {
        const r = e.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
      }
      const font = (e) => {
        const c = getComputedStyle(e)
        return `${c.fontFamily} ${c.fontSize} ${c.fontWeight}`
      }
      const visible = (e) => e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'
      const siteItem = [...document.querySelectorAll('nav[aria-label="Primary"] > a')].find(visible)
      const ribbon = document.querySelector('.site-ribbon')
      const self = [...document.querySelectorAll('nav[aria-label="Primary"] a[aria-current]')].map((a) => a.textContent.trim())
      return {
        items: [...nav.querySelectorAll('a')].map((a) => ({
          text: a.textContent.trim(),
          href: a.getAttribute('href'),
          current: a.getAttribute('aria-current'),
          box: box(a),
          offsetLeft: a.offsetLeft - nav.offsetLeft,
          font: font(a),
        })),
        nav: { box: box(nav), scrollWidth: nav.scrollWidth, clientWidth: nav.clientWidth, overflowX: getComputedStyle(nav).overflowX },
        // In page coordinates: the bar scrolls with the page, the ribbon is fixed at the top.
        bar: document.querySelector('.xbar') ? { ...box(document.querySelector('.xbar')), top: box(document.querySelector('.xbar')).top + window.scrollY } : null,
        ribbon: visible(ribbon) ? box(ribbon) : null,
        siteFont: siteItem ? font(siteItem) : null,
        self,
        viewport: window.innerWidth,
      }
    }
  }, SITE_URL)
}

/** The statements a view must make, each within one sentence somewhere on the page; `forbid` lists
 *  wordings that must not appear (one wording per statement). */
const WORDING = {
  models: {
    statements: [
      { name: 'labels not individually verified', all: [/not been individually verified/i] },
      { name: 'empty cell', all: [/empty cell means/i, /in this release/i] },
    ],
  },
  techniques: {
    statements: [
      { name: 'counts documents discussing both', all: [/discuss both/i, /model/i, /technique/i] },
      { name: 'not evidence of application', all: [/not evidence that the technique was applied/i, /deployed by its maker/i] },
      { name: 'grouping is an editorial draft', all: [/editorial grouping|a draft that no person has reviewed/i, /draft/i, /not part of the taxonomy/i] },
      { name: 'counts follow publication', all: [/counts follow how much is published/i] },
      { name: 'empty cell', all: [/empty cell means no documents were found in this release/i] },
      { name: 'labels not individually verified', all: [/not been individually verified/i] },
    ],
    forbid: [/no evidence was found/i],
  },
}

/** Each statement of the view's WORDING, the sentence it was found in and whether it sits above or
 *  below the table. A sentence may run over two blocks of one list item; blocks are searched whole. */
function findStatements(blocks, matrix) {
  return WORDING[matrix].statements.map((st) => {
    for (const b of blocks) {
      const sentence = b.text.split(/(?<=[.!?:])\s+(?=[A-Z“])/).find((x) => st.all.every((re) => re.test(x)))
      if (sentence) return { name: st.name, sentence, place: b.place }
    }
    return { name: st.name, sentence: null, place: null }
  })
}

const RATIO = /\d\s*(?:of|\/)\s*\d|%/i

/** Which lines must be in the footer of a route: the data line everywhere, the techniques line on the
 *  technique view and on document pages. */
function provenanceProblems(p, exp, route) {
  const t = exp.totals
  const tt = exp.tech_totals ?? {}
  const bad = []
  const data = p.lines.filter((l) => l.kind === 'data')
  const tech = p.lines.filter((l) => l.kind === 'techniques')
  for (const l of p.lines) {
    if (!l.inFooter) bad.push(`${l.kind} line outside the footer`)
    else if (!l.belowMain) bad.push(`${l.kind} line above the end of the main content`)
  }
  if (data.length !== 1) bad.push(`${data.length} data lines`)
  const line = data[0]
  if (line) {
    if (line.release !== t.release_tag) bad.push(`data-release ${line.release} ≠ ${t.release_tag}`)
    if (Number(line.documents) !== t.documents) bad.push(`data-documents ${line.documents} ≠ ${t.documents}`)
    if (line.modelsVersion !== t.taxonomies.models) bad.push(`models ${line.modelsVersion} ≠ ${t.taxonomies.models}`)
    if (line.orgsVersion !== t.taxonomies.orgs) bad.push(`orgs ${line.orgsVersion} ≠ ${t.taxonomies.orgs}`)
    if (!line.text.includes(t.release_id)) bad.push('release id not in the line text')
    if (!line.text.includes(t.documents.toLocaleString('en'))) bad.push('document count not in the line text')
  }
  if (route.techLine) {
    if (tech.length !== 1) bad.push(`${tech.length} techniques lines`)
    else {
      if (tech[0].techniquesVersion !== tt.taxonomy_version) bad.push(`techniques ${tech[0].techniquesVersion} ≠ ${tt.taxonomy_version}`)
      if (tech[0].groupingVersion !== tt.grouping_version) bad.push(`grouping ${tech[0].groupingVersion} ≠ ${tt.grouping_version}`)
      if (!/draft/i.test(tech[0].text)) bad.push('techniques line does not say “draft”')
    }
  }
  if (!p.projectLink) bad.push(`no “The Safety Stack” link to ${SITE_URL}`)
  if (route.matrix) {
    for (const x of findStatements(p.blocks, route.matrix)) if (!x.sentence) bad.push(`no statement “${x.name}”`)
    for (const re of WORDING[route.matrix].forbid ?? []) if (re.test(p.mainText)) bad.push(`says “${re.source}”`)
    const ratios = p.cellTexts.filter((x) => RATIO.test(x))
    if (route.matrix === 'techniques' && ratios.length)
      bad.push(`ratio or percentage in the matrix: ${some(ratios.map((x) => `“${x.trim().slice(0, 50)}”`), 2)}`)
  }
  return bad
}

/** The view menu of one load: one current item (the route's view) or none on a page of no view;
 *  at 1280 the bar under the ribbon, full width, the site menu's type, items >= 24 px; at 390 every
 *  item reachable inside the bar and >= 44 px high. */
function menuProblems(m, route, v, embedded = false) {
  if (!m) return ['no nav[aria-label="Explorer views"]']
  const bad = []
  if (m.items.some((i) => /\bMatrix\b/.test(i.text))) bad.push('the menu still says “Matrix”')
  const current = m.items.filter((i) => i.current === 'page')
  if (route.nav ? current.length !== 1 || current[0].href !== route.nav : current.length !== 0)
    bad.push(`aria-current on ${JSON.stringify(current.map((i) => i.href))}, expected ${route.nav ?? 'none'}`)
  if (v.width >= 1000) {
    if (!embedded && (!m.ribbon || Math.abs(m.bar.top - m.ribbon.bottom) > 1)) bad.push(`bar top ${m.bar?.top} ≠ ribbon bottom ${m.ribbon?.bottom}`)
    if (embedded && Math.abs(m.bar.top) > 1) bad.push(`bar top ${m.bar.top} in the frame`)
    if (Math.abs(m.bar.left) > 1 || Math.abs(m.bar.width - m.viewport) > 1) bad.push(`bar ${m.bar.left}+${m.bar.width} ≠ viewport ${m.viewport}`)
    if (!embedded && m.items.some((i) => i.font !== m.siteFont)) bad.push(`item font ${m.items[0].font} ≠ site menu ${m.siteFont}`)
    for (const i of m.items) if (i.box.width < 24 || i.box.height < 24) bad.push(`${i.text} ${Math.round(i.box.width)}×${Math.round(i.box.height)} < 24`)
  } else {
    for (const i of m.items) {
      if (i.box.height < 44) bad.push(`${i.text} ${Math.round(i.box.height)} px high < 44`)
      if (i.offsetLeft < -1 || i.offsetLeft + i.box.width > m.nav.scrollWidth + 1) bad.push(`${i.text} outside the menu's scroll area`)
    }
    if (m.nav.scrollWidth > m.nav.clientWidth + 1 && !/auto|scroll/.test(m.nav.overflowX)) bad.push('menu overflows without scrolling')
  }
  if (!embedded && v.width >= 1000 && !m.self.includes('Dataset explorer')) bad.push(`“Use the data” current entry ${JSON.stringify(m.self)}`)
  return bad
}

async function runAxe(page, axe) {
  if (!(await page.evaluate(() => 'axe' in window))) await page.addScriptTag({ content: axe.source })
  return page.evaluate(
    async ([tags]) => {
      const r = await window.axe.run(document, {
        runOnly: { type: 'tag', values: tags },
        rules: { 'target-size': { enabled: true } },
        resultTypes: ['violations'],
      })
      return r.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        nodes: v.nodes.length,
        targets: v.nodes.slice(0, 5).map((n) => ({ target: n.target.join(' '), html: n.html.slice(0, 300) })),
      }))
    },
    [AXE_TAGS],
  )
}

// --- the route sweep ---------------------------------------------------------------------------------

async function sweepVariant(browser, base, routes, v, exp, axe, shots) {
  const context = await newContext(browser, v)
  const out = []
  try {
    for (const route of routes) {
      const { page, log } = await openRoute(context, base, route)
      const r = { route: route.name, hash: route.hash, variant: v.key, ms: log.ms ?? null, note: log.note ?? null, error: log.error ?? null }
      try {
        if (!log.error) {
          const p = await readProvenance(page)
          Object.assign(r, { title: p.title, scroll: p.scroll, notFound: p.notFound, errorState: p.errorState })
          r.provenance = provenanceProblems(p, exp, route)
          r.menu = menuProblems(p.menu, route, v)
          r.menuSizes = p.menu?.items.map((i) => `${Math.round(i.box.width)}×${Math.round(i.box.height)}`)
          Object.assign(r, { oldName: p.oldName, flagRows: p.flagRows, gridY: p.gridY })
          if (route.matrix) r.statements = findStatements(p.blocks, route.matrix)
          await page.screenshot({ path: join(shots, `${route.name}-${v.key}.png`), fullPage: true })
          if (route.name === 'models' || route.name === 'techniques') {
            await page.screenshot({ path: join(shots, `${route.name}-${v.key}-viewport.png`) })
            // The bar: the view menu's row and the full-width strip around it.
            await page.locator('nav[aria-label="Explorer views"]').locator('xpath=../..').screenshot({ path: join(shots, `menu-${route.name}-${v.key}.png`) })
          }
          r.axe = axe ? await runAxe(page, axe) : null
          for (const h of await pageHosts(page)) log.hosts[h] ??= 0 // 0: seen by the page only
        }
      } catch (err) {
        r.error = err.message.split('\n')[0]
      }
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
      log.stop()
      await page.close()
      Object.assign(r, { console: log.console, pageErrors: log.pageErrors, failed: log.failed, http: log.http, hosts: log.hosts })
      out.push(r)
      process.stderr.write(`  ${v.key} ${route.name} ${r.ms ?? '-'}ms${r.error ? ` ERROR ${r.error}` : ''}\n`)
    }
  } finally {
    await context.close()
  }
  return out
}

function reportRoutes(checks, routes, loads, ownHost) {
  for (const route of routes) {
    const rs = loads.filter((l) => l.route === route.name)
    const load = new Map() // problem → the variants it occurred on
    for (const r of rs) {
      const p = []
      if (r.error) p.push(`not rendered: ${r.error}`)
      p.push(...r.console.map((m) => `console ${m}`), ...r.pageErrors.map((m) => `uncaught ${m}`))
      p.push(...r.failed.map((m) => `failed ${m}`), ...r.http.map((m) => `HTTP ${m}`))
      p.push(...Object.keys(r.hosts).filter((h) => h !== ownHost).map((h) => `request to ${h}`))
      if (!r.error && r.notFound !== !!route.notFound) p.push(route.notFound ? 'no not-found view' : 'shows the not-found view')
      if (r.errorState) p.push('error state (role=alert)')
      if (r.title !== undefined && !/Dataset explorer — The Safety Stack$/.test(r.title)) p.push(`title “${r.title}”`)
      if (r.route.startsWith('models') && r.title !== undefined && !r.title.startsWith('Models — ')) p.push(`title “${r.title}” for Models`)
      if (r.oldName) p.push('“Model explorer” in the page text')
      if (r.flagRows) p.push(`${r.flagRows} document rows carry the flag mark`)
      for (const x of p) load.set(x, [...(load.get(x) ?? []), r.variant])
    }
    const ms = rs.map((r) => r.ms).filter((x) => x !== null)
    checks.add(
      `load:${route.name}`,
      load.size === 0,
      load.size
        ? some([...load].map(([x, vs]) => `${x} [${vs.length === rs.length ? 'all' : vs.join(',')}]`), 6)
        : `${rs.length} loads clean, ${Math.min(...ms)}–${Math.max(...ms)} ms, “${rs[0]?.title}”${rs[0]?.note ? `, ${rs[0].note}` : ''}`,
    )

    // Against the emulated width, not `innerWidth`: a mobile browser widens its layout viewport to fit
    // content that overflows, so `innerWidth` grows with the very overflow this looks for.
    const phone = rs.filter((r) => r.variant.startsWith('390') && r.scroll)
    const wide = phone.filter((r) => r.scroll.width > PHONE_WIDTH || r.scroll.inner > PHONE_WIDTH)
    checks.add(
      `scroll:${route.name}`,
      phone.length > 0 && wide.length === 0,
      wide.length
        ? wide.map((r) => `${r.variant}: scrollWidth ${r.scroll.width}, innerWidth ${r.scroll.inner} > ${PHONE_WIDTH}`).join('; ')
        : phone.length
          ? `scrollWidth ${phone.map((r) => r.scroll.width).join('/')} ≤ ${PHONE_WIDTH}`
          : 'no 390 px load rendered',
    )

    const prov = rs.filter((r) => r.provenance?.length).map((r) => `${r.variant}: ${some(r.provenance, 2)}`)
    const provSeen = rs.filter((r) => r.provenance).length
    checks.add(
      `provenance:${route.name}`,
      provSeen > 0 && prov.length === 0,
      prov.length
        ? some(prov, 4)
        : provSeen
          ? `${provSeen} loads: data line in the footer${route.techLine ? ', techniques line in the footer' : ''}, project link${route.matrix ? ', statements' : ''}`
          : 'not rendered',
    )

    const menu = new Map()
    for (const r of rs) for (const x of r.menu ?? []) menu.set(x, [...(menu.get(x) ?? []), r.variant])
    const sizes = [...new Set(rs.filter((r) => r.menuSizes).map((r) => `${r.variant.split('-')[0]}: ${r.menuSizes.join(' ')}`))]
    checks.add(
      `menu:${route.name}`,
      menu.size === 0 && rs.some((r) => r.menu),
      menu.size
        ? some([...menu].map(([x, vs]) => `${x} [${vs.length === rs.length ? 'all' : vs.join(',')}]`), 4)
        : `current ${route.nav ?? 'none'}; item sizes ${sizes.join('; ')}`,
    )

    const axed = rs.filter((r) => r.axe)
    if (axed.length === 0) continue
    // `id×nodes` per variant; variants with the same result are listed together.
    const byResult = new Map()
    for (const r of axed) {
      const k = r.axe.map((x) => `${x.id}×${x.nodes}`).join(', ') || 'no violations'
      byResult.set(k, [...(byResult.get(k) ?? []), r.variant])
    }
    const failing = axed.some((r) => r.axe.some((x) => FAIL_AXE.has(x.id)))
    checks.add(`axe:${route.name}`, !failing, [...byResult].map(([k, vs]) => `${vs.length === rs.length ? 'all' : vs.join(',')}: ${k}`).join(' | '))
  }
  // The statements of each matrix view, over all its loads, with the sentence found and its place.
  for (const matrix of Object.keys(WORDING)) {
    const ls = loads.filter((l) => l.statements && routes.find((r) => r.name === l.route)?.matrix === matrix)
    if (!ls.length) continue
    const missing = ls.flatMap((l) => l.statements.filter((x) => !x.sentence).map((x) => `${l.route} ${l.variant}: ${x.name}`))
    checks.add(
      `wording:${matrix}`,
      missing.length === 0,
      missing.length
        ? some(missing, 4)
        : `${ls[0].statements.length} statements in all ${ls.length} loads: ` +
            ls[0].statements.map((x) => `${x.name} (${x.place} the table) “${x.sentence.slice(0, 60)}…”`).join('; '),
      ls[0].statements,
    )
  }
  // The first grid row of each matrix: within the first 700 px at 1280 is the aim (reported only).
  const grid = loads.filter((l) => l.gridY !== null && l.gridY !== undefined && ['models', 'techniques'].includes(l.route))
  if (grid.length)
    checks.add(
      'gridrow',
      true,
      grid.map((l) => `${l.route} ${l.variant} y=${l.gridY}${l.variant.startsWith('1280') && l.gridY > 700 ? ' (below 700)' : ''}`).join('; '),
    )
  // Per scheme: every violation id with the number of route loads it appears on and its nodes.
  for (const scheme of ['light', 'dark']) {
    const ids = new Map()
    for (const r of loads.filter((l) => l.variant.endsWith(scheme) && l.axe))
      for (const x of r.axe) {
        const e = ids.get(x.id) ?? { loads: 0, nodes: 0 }
        ids.set(x.id, { loads: e.loads + 1, nodes: e.nodes + x.nodes })
      }
    const failing = [...ids.keys()].filter((id) => FAIL_AXE.has(id))
    checks.add(
      `axe-summary:${scheme}`,
      failing.length === 0,
      [...ids].map(([id, e]) => `${id} on ${e.loads} loads (${e.nodes} nodes)`).join('; ') || 'no violations',
    )
  }
}

// --- theme, no-JS, head ------------------------------------------------------------------------------

function themeState(page) {
  return page.evaluate(() => {
    let stored = null
    try {
      stored = localStorage.getItem('tss-theme')
    } catch {
      // storage blocked
    }
    return {
      attr: document.documentElement.getAttribute('data-theme'),
      bg: getComputedStyle(document.body).backgroundColor,
      stored,
    }
  })
}

async function checkTheme(checks, browser, base, shots) {
  for (const v of VARIANTS.filter((x) => x.width === 1280)) {
    const context = await newContext(browser, v)
    const route = { hash: MATRICES.models.hash, ready: READY.matrix }
    const { page, log } = await openRoute(context, base, route)
    try {
      if (log.error) throw new Error(log.error)
      const before = await themeState(page)
      const toggle = page
        .locator('[data-theme-toggle]')
        .or(page.getByRole('button', { name: /switch to (dark|light)|theme/i }))
        .filter({ visible: true })
        .first()
      if ((await toggle.count()) === 0) throw new Error('no visible theme toggle ([data-theme-toggle] or a “switch to … mode” button)')
      await toggle.click()
      await page.waitForTimeout(300)
      const after = await themeState(page)
      await page.screenshot({ path: join(shots, `theme-toggled-${v.key}.png`) })
      await page.reload({ waitUntil: 'domcontentloaded' })
      await waitReady(page, route.ready)
      const reloaded = await themeState(page)
      const problems = []
      if (after.bg === before.bg) problems.push(`background stayed ${before.bg}`)
      if (reloaded.bg !== after.bg) problems.push(`after reload background ${reloaded.bg}, not ${after.bg}`)
      if (log.console.length || log.pageErrors.length) problems.push(some([...log.console, ...log.pageErrors], 2))
      checks.add(
        `theme:${v.scheme}`,
        problems.length === 0,
        problems.length
          ? problems.join('; ')
          : `${before.bg} → ${after.bg} (data-theme ${after.attr}, stored ${after.stored}), kept after reload`,
        { before, after, reloaded },
      )
    } catch (err) {
      checks.add(`theme:${v.scheme}`, false, err.message.split('\n')[0])
    } finally {
      log.stop()
      await context.close()
    }
  }
}

async function checkNoJs(checks, browser, base, shots) {
  const context = await newContext(browser, VARIANTS[0], { javaScriptEnabled: false })
  const page = await context.newPage()
  const log = watch(page)
  try {
    await page.goto(`${base}/`, { waitUntil: 'load', timeout: TIMEOUT })
    const ns = page.locator('noscript')
    const text = (await ns.count()) ? (await page.locator('body').innerText()).trim() : ''
    const hrefs = await page.locator('a').evaluateAll((as) => as.map((a) => a.href))
    await page.screenshot({ path: join(shots, 'nojs-1280-light.png'), fullPage: true })
    const problems = []
    if (!text) problems.push('no <noscript> message shown')
    if (!/The Safety Stack/.test(text)) problems.push('message does not name The Safety Stack')
    if (!/Dataset explorer/.test(text) || /Model explorer/.test(text)) problems.push('message does not call the tool “Dataset explorer”')
    if (!hrefs.some((h) => h.startsWith(SITE_URL))) problems.push(`no link to ${SITE_URL}`)
    if (!hrefs.some((h) => /huggingface\.co\/datasets\//.test(h))) problems.push('no link to the dataset')
    checks.add('nojs', problems.length === 0, problems.length ? problems.join('; ') : `“${text.slice(0, 120).replace(/\s+/g, ' ')}…”`, {
      text,
      hrefs,
    })
  } catch (err) {
    checks.add('nojs', false, err.message.split('\n')[0])
  } finally {
    log.stop()
    await context.close()
  }
}

async function checkHead(checks, browser, base, loads) {
  const html = await (await fetch(`${base}/`)).text()
  const context = await newContext(browser, VARIANTS[0])
  const page = await context.newPage()
  try {
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: TIMEOUT })
    const head = await page.evaluate(() => {
      const meta = (k) => document.querySelector(`meta[name="${k}"], meta[property="${k}"]`)?.getAttribute('content') ?? null
      const keys = ['description', 'og:title', 'og:description', 'og:image', 'og:type', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'color-scheme']
      return {
        meta: Object.fromEntries(keys.map((k) => [k, meta(k)])),
        themeColors: [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => `${m.content} ${m.media}`),
        icons: [...document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"]')].map((l) => l.href),
      }
    })
    head.staticTitle = /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? null
    head.icons = await Promise.all(
      head.icons.map(async (href) => {
        const same = new URL(href).origin === new URL(base).origin
        const status = same ? (await fetch(href)).status : null
        return { href: same ? new URL(href).pathname : href, sameOrigin: same, status }
      }),
    )
    head.routeTitles = Object.fromEntries(loads.filter((l) => l.variant === '1280-light').map((l) => [l.route, l.title ?? null]))
    const problems = []
    if (head.staticTitle !== 'Dataset explorer — The Safety Stack') problems.push(`title “${head.staticTitle}”`)
    const headHtml = /<head>[\s\S]*<\/head>/.exec(html)?.[0] ?? ''
    if (/Model explorer/.test(headHtml)) problems.push('“Model explorer” in the head')
    if (/http-equiv=["']?content-security-policy/i.test(headHtml)) problems.push('a Content-Security-Policy meta in index.html')
    for (const k of ['description', 'og:title', 'og:description', 'og:image', 'twitter:card']) if (!head.meta[k]) problems.push(`no ${k}`)
    if (head.icons.length === 0) problems.push('no favicon link')
    for (const i of head.icons) if (!i.sameOrigin || i.status !== 200) problems.push(`icon ${i.href}: ${i.sameOrigin ? i.status : 'other origin'}`)
    checks.add(
      'head',
      problems.length === 0,
      problems.length ? problems.join('; ') : `“${head.staticTitle}”, ${head.icons.length} icons, og/twitter present`,
      head,
    )
  } catch (err) {
    checks.add('head', false, err.message.split('\n')[0])
  } finally {
    await context.close()
  }
}

// --- the numbers -------------------------------------------------------------------------------------

/** Put the matrix's switch `attr` (its table attribute `data-<attr>`) at `value`, by clicking its
 *  button; a no-op when it is there already. */
async function switchTo(page, m, attr, value) {
  const done = `${m.table}[data-${attr}=${q(value)}] th[data-row]`
  if ((await page.locator(done).count()) > 0) return
  await page.getByRole('button', { name: m.switches[attr][value], exact: true }).click()
  await page.waitForSelector(done, { timeout: TIMEOUT })
}

/** Expand the row toggles of `ancestors` ({id, level?}, root first) by clicking them, then wait for
 *  the row `node` ({id, level?}) when one is given. */
async function expandTo(page, ancestors, node) {
  for (const a of ancestors) {
    // The row toggle, not another disclosure button of the header (the technique rows' "i").
    const t = page.locator(`${rowSel(a.id, a.level)} button[aria-expanded]:is([aria-label^="expand "], [aria-label^="collapse "])`)
    if ((await t.getAttribute('aria-expanded')) === 'false') await t.click()
  }
  if (node) await page.waitForSelector(rowSel(node.id, node.level), { state: 'attached', timeout: 10_000 })
}

/** The cell (row, col): the row's cell with that `data-col`, else the one at the column header's
 *  position (an empty cell of the model matrix has no data attributes and reads as 0, not missing). */
function readCell(page, row, col, level) {
  return page.evaluate(
    ([row, col, level]) => {
      const th = [...document.querySelectorAll('th[data-row]')].find(
        (e) => e.dataset.row === row && (!level || e.dataset.rowLevel === level),
      )
      if (!th) return { error: 'no row header' }
      const heads = [...th.closest('table').querySelectorAll('thead th')]
      const idx = heads.findIndex((h) => h.dataset.col === col)
      if (idx < 0) return { error: 'no column header' }
      const tr = th.closest('tr')
      const td = [...tr.children].find((c) => c.dataset.col === col) ?? tr.children[idx]
      return {
        total: Number(th.dataset.total),
        colTotal: Number(heads[idx].dataset.total),
        count: td?.dataset.count === undefined ? null : Number(td.dataset.count),
        cellRow: td?.dataset.row ?? null,
        cellCol: td?.dataset.col ?? null,
        text: td?.textContent.trim() ?? '',
        title: td?.getAttribute('title') ?? '',
      }
    },
    [row, col, level ?? null],
  )
}

/** One expected cell against the page; returns the problems. */
function cellProblems(e, got, m) {
  if (got.error) return [got.error]
  const bad = []
  const count = got.count ?? (got.text === '' ? 0 : NaN)
  if (count !== e.want) bad.push(`count ${got.count ?? `empty “${got.text}”`} ≠ ${e.want}`)
  if (got.count !== null && (got.cellRow !== e.row || got.cellCol !== e.col)) bad.push(`cell is ${got.cellRow}×${got.cellCol}`)
  if (got.count > 0 && !textMatchesCount(got.text, got.count)) bad.push(`text “${got.text}” for ${got.count}`)
  if (count === 0 && m.emptyText && !`${got.title} ${got.text}`.includes(m.emptyText)) bad.push(`empty cell does not say “${m.emptyText}”`)
  if (e.rowTotal !== undefined && got.total !== e.rowTotal) bad.push(`row total ${got.total} ≠ ${e.rowTotal}`)
  if (e.colTotal !== undefined && got.colTotal !== e.colTotal) bad.push(`column total ${got.colTotal} ≠ ${e.colTotal}`)
  return bad
}

/** Every expected cell of CELL_CHECKS, one page per switch state, rows expanded by clicking. */
async function checkCells(checks, browser, base, exp, ctx, only) {
  for (const spec of CELL_CHECKS.filter(only)) {
    const m = MATRICES[spec.matrix]
    const cells = spec.cells(exp).map((c) => spec.read(c, ctx))
    const byState = new Map()
    for (const e of cells) byState.set(JSON.stringify(e.state), [...(byState.get(JSON.stringify(e.state)) ?? []), e])
    const rows = []
    try {
      for (const [state, group] of byState) {
        await withPage(browser, base, m.hash, `${m.table} th[data-row]`, async (page) => {
          for (const [attr, value] of Object.entries(JSON.parse(state))) await switchTo(page, m, attr, value)
          for (const e of group) {
            await expandTo(page, e.ancestors, { id: e.row, level: e.level })
            const got = await readCell(page, e.row, e.col, e.level)
            rows.push({ ...e, ancestors: undefined, got, bad: cellProblems(e, got, m) })
          }
        })
      }
      const bad = rows.filter((r) => r.bad.length)
      const tally = new Map()
      for (const r of rows) {
        const k = r.tag ?? Object.values(r.state).join('/')
        tally.set(k, (tally.get(k) ?? 0) + 1)
      }
      const zero = rows.filter((r) => r.want === 0).length
      checks.add(
        spec.key,
        bad.length === 0 && rows.length > 0,
        `${rows.length} cells (${rows.length - zero} non-empty, ${zero} empty; ${[...tally].map(([k, n]) => `${k} ${n}`).join(', ')}), ` +
          `counts, cell text${rows.some((r) => r.rowTotal !== undefined) ? ', row totals' : ''}${rows.some((r) => r.colTotal !== undefined) ? ', column totals' : ''}, ` +
          `${bad.length} mismatches` +
          (bad.length ? `: ${some(bad.map((r) => `${r.row}${r.level ? `[${r.level}]` : ''}×${r.col} ${r.bad.join(', ')}`))}` : ''),
        rows,
      )
    } catch (err) {
      checks.add(spec.key, false, `${err.message.split('\n')[0]} (after ${rows.length} of ${cells.length} cells)`, rows)
    }
  }
}

/** A document page as data: graded rows (role badges outside the evidence, quotes in order), rejected
 *  candidates, variant bases, extra models, title, author links, stand-in note. */
function readDocPage(page) {
  return page.evaluate(() => {
    const art = document.querySelector('[data-doc-id]')
    const QUOTES = '[data-quote], [data-quote-same]'
    // A badge belongs to the row (not to one quote's evidence) when the smallest element around it
    // that holds a quote is the row itself.
    const rowBadges = (row) =>
      Object.fromEntries(
        [...row.querySelectorAll('[data-role][data-strength]')]
          .filter((b) => {
            let a = b.parentElement
            while (a !== row && !a.querySelector(QUOTES)) a = a.parentElement
            return a === row
          })
          .map((b) => [b.dataset.role, Number(b.dataset.strength)]),
      )
    return {
      title: art.querySelector('h1')?.textContent.trim() ?? null,
      authors: art.querySelectorAll('a[href^="#/person/"]').length,
      rows: [...art.querySelectorAll('[data-node]')].map((r) => ({
        node: r.dataset.node,
        roles: rowBadges(r),
        quotes: [...r.querySelectorAll(QUOTES)].map((e) => (e.hasAttribute('data-quote') ? { text: e.textContent } : { same: e.dataset.quoteSame })),
      })),
      zero: [...art.querySelectorAll('[data-zero-node]')].map((e) => e.dataset.zeroNode),
      variantBases: [...new Set([...art.querySelectorAll('[data-variant-base]')].map((e) => e.dataset.variantBase))],
      variants: [...art.querySelectorAll('[data-variant-base]')].map((e) => ({
        base: e.dataset.variantBase,
        roles: Object.fromEntries([...e.querySelectorAll('[data-role][data-strength]')].map((b) => [b.dataset.role, Number(b.dataset.strength)])),
      })),
      extras: [...art.querySelectorAll('[data-extra]')].map((e) => e.dataset.extra),
      standIn: art.querySelector('[data-stand-in]')?.textContent ?? null,
    }
  })
}

const QUOTE_MARKS = /^[“"‘'«]([\s\S]*)[”"’'»]$/

/** A rendered quote against the expected string: exact, after trimming whitespace, or after also
 *  dropping one pair of surrounding quotation marks. Returns the normalisation needed, or null. */
function quoteMatch(rendered, want) {
  if (rendered === want) return 'exact'
  const t = rendered.trim()
  if (t === want) return 'trimmed'
  const m = QUOTE_MARKS.exec(t)
  return m && m[1].trim() === want ? 'unquoted' : null
}

/** `…shown… ≠ …expected…` around the first character where two strings part. */
function firstDiff(a, b) {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  const at = (s) => JSON.stringify(s.slice(Math.max(0, i - 20), i + 20))
  return `at character ${i}: ${at(a)} ≠ ${at(b)}`
}

function compareDoc(want, got) {
  const bad = []
  const norm = { exact: 0, trimmed: 0, unquoted: 0, same: 0 }
  const wantTitle = want.title ?? '(untitled)'
  if (got.title !== wantTitle) bad.push(`title “${got.title}” ≠ “${wantTitle}”`)
  if (got.authors !== want.authors) bad.push(`${got.authors} author links ≠ ${want.authors}`)
  const gotRows = new Map(got.rows.map((r) => [r.node, r]))
  if (gotRows.size !== got.rows.length) bad.push('a node is rendered twice')
  const wantNodes = want.rows.map((r) => r.node_id)
  const extra = [...gotRows.keys()].filter((n) => !wantNodes.includes(n))
  if (extra.length) bad.push(`rows not in the release: ${extra.join(', ')}`)
  const shown = new Map(got.rows.map((r) => [r.node, r.quotes.filter((x) => 'text' in x).map((x) => x.text.trim())]))
  for (const w of want.rows) {
    const g = gotRows.get(w.node_id)
    if (!g) {
      bad.push(`row ${w.node_id} missing`)
      continue
    }
    if (!sameJson(Object.entries(g.roles).sort(), Object.entries(w.roles).sort()))
      bad.push(`${w.node_id} roles ${JSON.stringify(g.roles)} ≠ ${JSON.stringify(w.roles)}`)
    if (g.quotes.length !== w.quotes.length) bad.push(`${w.node_id}: ${g.quotes.length} quotes ≠ ${w.quotes.length}`)
    w.quotes.forEach((wq, i) => {
      const gq = g.quotes[i]
      if (!gq) return
      if ('same' in gq) {
        // A back-reference: the quote must be shown, verbatim, on the row it points to.
        if ((shown.get(gq.same) ?? []).some((s) => quoteMatch(s, wq))) norm.same++
        else bad.push(`${w.node_id} quote ${i + 1}: “same as ${gq.same}”, which does not show “${wq.slice(0, 60)}”`)
        return
      }
      const how = quoteMatch(gq.text, wq)
      if (how) norm[how]++
      else bad.push(`${w.node_id} quote ${i + 1}: ${firstDiff(gq.text.trim(), wq)}`)
    })
  }
  if (!sameJson(got.zero, want.zero)) bad.push(`rejected ${JSON.stringify(got.zero)} ≠ ${JSON.stringify(want.zero)}`)
  if (!sameJson(got.variantBases, want.variant_bases)) bad.push(`variant bases ${JSON.stringify(got.variantBases)} ≠ ${JSON.stringify(want.variant_bases)}`)
  if (!sameJson(got.extras, want.extra_models)) bad.push(`extra models ${JSON.stringify(got.extras)} ≠ ${JSON.stringify(want.extra_models)}`)
  const standIn = want.provenance !== 'pipeline'
  if (standIn !== (got.standIn !== null)) bad.push(standIn ? 'no stand-in note' : 'stand-in note on a pipeline document')
  if (standIn && got.standIn && want.annotator && !got.standIn.includes(want.annotator)) bad.push(`stand-in note does not name ${want.annotator}`)
  return { bad, norm }
}

async function withPage(browser, base, hash, ready, fn) {
  const context = await newContext(browser, VARIANTS[0])
  const { page, log } = await openRoute(context, base, { hash, ready })
  try {
    if (log.error) throw new Error(log.error)
    return await fn(page)
  } finally {
    log.stop()
    await context.close()
  }
}

async function checkDocuments(checks, browser, base, exp) {
  const results = []
  const norm = { exact: 0, trimmed: 0, unquoted: 0, same: 0 }
  for (const want of exp.documents) {
    try {
      const got = await withPage(browser, base, `#/doc/${want.doc_id}`, READY.doc, readDocPage)
      const r = compareDoc(want, got)
      for (const k in norm) norm[k] += r.norm[k]
      results.push({ doc: want.doc_id, bad: r.bad, got })
    } catch (err) {
      results.push({ doc: want.doc_id, bad: [err.message.split('\n')[0]] })
    }
  }
  const bad = results.filter((r) => r.bad.length)
  const rows = exp.documents.reduce((n, d) => n + d.rows.length, 0)
  const quotes = exp.documents.reduce((n, d) => n + d.rows.reduce((k, r) => k + r.quotes.length, 0), 0)
  checks.add(
    'documents',
    bad.length === 0,
    `${exp.documents.length} documents, ${rows} model rows, ${quotes} quotes ` +
      `(exact ${norm.exact}, after trimming ${norm.trimmed}, after dropping quotation marks ${norm.unquoted}, back-references ${norm.same}), ` +
      `${bad.length} documents differ` +
      (bad.length ? `: ${some(bad.map((r) => `${r.doc} ${some(r.bad, 2)}`))}` : ''),
    results,
  )
}

async function checkModels(checks, browser, base, exp) {
  const results = []
  for (const m of exp.models) {
    try {
      const got = await withPage(browser, base, `#/model/${encodeURIComponent(m.node_id)}`, READY.model, (page) =>
        page.evaluate(() => {
          const root = document.querySelector('[data-node][data-total]:not(tr)')
          const deriv = document.querySelector('[data-derivative-only]')
          return {
            node: root.dataset.node,
            total: Number(root.dataset.total),
            roles: Object.fromEntries([...root.querySelectorAll('[data-role][data-count]')].map((b) => [b.dataset.role, Number(b.dataset.count)])),
            derivative: deriv ? Number(deriv.dataset.derivativeOnly) : 0,
            derivativeText: deriv?.textContent.replace(/\s+/g, ' ').trim() ?? null,
          }
        }),
      )
      const bad = []
      if (got.total !== m.documents) bad.push(`total ${got.total} ≠ ${m.documents}`)
      const further = m.further_derivative_docs ?? 0
      if (got.derivative !== further) bad.push(`derivative line ${got.derivative} ≠ ${further}`)
      if (further && got.derivativeText && !got.derivativeText.startsWith(`${further.toLocaleString('en')} further document`))
        bad.push(`derivative line reads “${got.derivativeText.slice(0, 60)}”`)
      for (const [role, n] of Object.entries(m.per_role)) if ((got.roles[role] ?? 0) !== n) bad.push(`${role} ${got.roles[role] ?? 'no bar'} ≠ ${n}`)
      results.push({ node: m.node_id, bad, got })
    } catch (err) {
      results.push({ node: m.node_id, bad: [err.message.split('\n')[0]] })
    }
  }
  const bad = results.filter((r) => r.bad.length)
  checks.add(
    'models',
    bad.length === 0,
    `${results.length} model pages (total, 10 role bars, derivative line ` +
      `${results.filter((r) => r.got?.derivative).map((r) => `${r.node} ${r.got.derivative}`).join(', ') || 'none'}; catalogue rows only), ${bad.length} differ` +
      (bad.length ? `: ${some(bad.map((r) => `${r.node} ${some(r.bad, 3)}`))}` : ''),
    results,
  )
}

async function checkOrgs(checks, browser, base, exp) {
  const results = []
  for (const o of exp.orgs) {
    try {
      const got = await withPage(browser, base, `#/org/${encodeURIComponent(o.org)}`, READY.org, (page) =>
        page.evaluate(() => {
          const root = document.querySelector('[data-org][data-total]')
          const basis = (b) => Number(root.querySelector(`[data-basis="${b}"]`)?.textContent.replace(/,/g, '') ?? NaN)
          return { total: Number(root.dataset.total), channel: basis('channel'), affiliation: basis('affiliation'), h1: root.querySelector('h1')?.textContent }
        }).then(async (x) => ({ ...x, list: await readTouchList(page) })),
      )
      const bad = []
      if (got.total !== o.documents_with_sub_units) bad.push(`total ${got.total} ≠ ${o.documents_with_sub_units} (own ${o.documents_own})`)
      for (const b of ['channel', 'affiliation'])
        if (got[b] !== o.by_basis_with_sub_units[b]) bad.push(`${b} ${got[b]} ≠ ${o.by_basis_with_sub_units[b]} (own ${o.by_basis_own[b]})`)
      if (got.h1 !== o.name) bad.push(`heading “${got.h1}” ≠ “${o.name}”`)
      bad.push(...touchListProblems(got.list, o))
      results.push({ org: o.org, bad, got })
    } catch (err) {
      results.push({ org: o.org, bad: [err.message.split('\n')[0]] })
    }
  }
  const bad = results.filter((r) => r.bad.length)
  checks.add(
    'orgs',
    bad.length === 0,
    `${results.length} organisation pages (total, by basis, name, model list: first ${exp.orgs[0]?.top_models?.length ?? 0} entries and counts, ` +
      `“Models (N)”, no role badge, order; counts include sub-units), ${bad.length} differ` +
      (bad.length ? `: ${some(bad.map((r) => `${r.org} ${some(r.bad, 3)}`))}` : ''),
    results,
  )
}

/** The model list of an organisation or person page (`li[data-touch-node][data-touch-docs]`). */
function readTouchList(page) {
  return page.evaluate(() => {
    const items = [...document.querySelectorAll('li[data-touch-node]')]
    const section = items[0]?.closest('section') ?? null
    return {
      items: items.map((li) => ({ node: li.dataset.touchNode, docs: Number(li.dataset.touchDocs), name: li.querySelector('a')?.textContent.trim() })),
      roleBadges: section ? section.querySelectorAll('[data-role]').length : 0,
      heading: section?.querySelector('h2')?.textContent.replace(/\s+/g, ' ').trim() ?? null,
    }
  })
}

/** Problems of a model list: role badges, order by document count, and (with expected values) the
 *  heading's count and the first entries. Ties are compared as sets; for a tie that runs past the end
 *  of the expected list, its expected models must be among the page's models with that count, unless
 *  the page's own list is cut inside the tie too (then only the counts are compared). */
function touchListProblems(list, want) {
  const bad = []
  if (list.items.length === 0) return ['no model list']
  if (list.roleBadges) bad.push(`${list.roleBadges} role badges in the model list`)
  if (list.items.some((x, i) => i > 0 && x.docs > list.items[i - 1].docs)) bad.push('model list not ordered by document count')
  if (!want?.top_models) return bad
  const m = /\((\d[\d,]*)\)/.exec(list.heading ?? '')
  if (!m || Number(m[1].replace(/,/g, '')) !== want.models_listed) bad.push(`heading “${list.heading}”, expected ${want.models_listed} models`)
  const top = want.top_models
  const got = list.items.slice(0, top.length)
  if (!sameJson(got.map((x) => x.docs), top.map((x) => x.documents)))
    bad.push(`counts ${JSON.stringify(got.map((x) => x.docs))} ≠ ${JSON.stringify(top.map((x) => x.documents))}`)
  const cut = top[top.length - 1]?.documents
  const tiedPastEnd = list.items.length > top.length && list.items[top.length].docs === cut
  for (const n of new Set(top.map((x) => x.documents))) {
    if (tiedPastEnd && n === cut) {
      const last = list.items[list.items.length - 1]
      if (last.docs === cut && want.models_listed > list.items.length) continue
      const shown = new Set(list.items.filter((x) => x.docs === n).map((x) => x.node))
      const absent = top.filter((x) => x.documents === n && !shown.has(x.node_id)).map((x) => x.node_id)
      if (absent.length) bad.push(`models with ${n} documents missing from the list: ${JSON.stringify(absent)}`)
      continue
    }
    const a = got.filter((x) => x.docs === n).map((x) => x.node).sort()
    const b = top.filter((x) => x.documents === n).map((x) => x.node_id).sort()
    if (!sameJson(a, b)) bad.push(`models with ${n} documents ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`)
  }
  for (const x of got) {
    const w = top.find((t) => t.node_id === x.node)
    if (w && w.name !== x.name) bad.push(`${x.node} shown as “${x.name}”, expected “${w.name}”`)
  }
  return bad
}

/** Three non-empty role cells (one per level where possible): the drawer lists as many documents as
 *  the cell counts, and its first document has the row's node or a node below it with the column's
 *  role at strength 1 or more on its own page. */
async function checkDrawer(checks, browser, base, exp, core) {
  const m = MATRICES.models
  const picks = ['root', 'mid', 'leaf'].map((lv) => exp.matrix_roles.find((c) => c.level === lv && c.documents > 0)).filter(Boolean)
  const results = []
  for (const c of picks) {
    try {
      const got = await withPage(browser, base, m.hash, READY.matrix, async (page) => {
        await expandTo(page, modelAncestors(core, c.node_id), { id: c.node_id })
        const cell = page.locator(`td[data-row=${q(c.node_id)}][data-col=${q(c.role)}]`)
        const count = Number(await cell.getAttribute('data-count'))
        await cell.click()
        const drawer = `[data-drawer][data-row=${q(c.node_id)}][data-col=${q(c.role)}]`
        await page.waitForSelector(`${drawer} [data-doc-row]`, { timeout: TIMEOUT })
        return {
          count,
          drawer: Number(await page.getAttribute(drawer, 'data-count')),
          list: Number(await page.getAttribute(`${drawer} [data-total]`, 'data-total')),
          first: await page.getAttribute(`${drawer} [data-doc-row]`, 'data-doc-row'),
        }
      })
      const doc = await withPage(browser, base, `#/doc/${got.first}`, READY.doc, readDocPage)
      const sub = m.subtree(core, c.node_id)
      const has = (roles) => (roles[c.role] ?? 0) >= 1
      // Catalogue rows only: a named derivative of the row's model does not count for it.
      const via = doc.rows.find((r) => sub.has(r.node) && has(r.roles))?.node
      const bad = []
      if (got.count !== c.documents) bad.push(`cell ${got.count} ≠ expected ${c.documents}`)
      if (got.drawer !== got.count || got.list !== got.count) bad.push(`drawer ${got.drawer}, list ${got.list}, cell ${got.count}`)
      if (!via) bad.push(`first document ${got.first} has no ${c.role} ≥ 1 under ${c.node_id}`)
      results.push({ cell: `${c.node_id}×${c.role}`, ...got, via, bad })
    } catch (err) {
      results.push({ cell: `${c.node_id}×${c.role}`, bad: [err.message.split('\n')[0]] })
    }
  }
  const bad = results.filter((r) => r.bad.length)
  checks.add(
    'drawer',
    bad.length === 0 && results.length > 0,
    results.map((r) => (r.bad.length ? `${r.cell}: ${r.bad.join(', ')}` : `${r.cell} ${r.count} listed, first ${r.first} via ${r.via}`)).join('; '),
    results,
  )
}

// --- the technique matrix ------------------------------------------------------------------------------

/** The column headers of both column sets against `tech_columns` (key, label, total, order), and the
 *  row labels of both levels against the grouping file's short labels. */
async function checkTechColumns(checks, browser, base, exp, ctx) {
  const m = MATRICES.techniques
  const cols = []
  const labels = []
  let nCols = 0
  let nLabels = 0
  try {
    await withPage(browser, base, m.hash, READY.techniques, async (page) => {
      for (const set of Object.keys(m.switches.columns)) {
        await switchTo(page, m, 'columns', set)
        const got = await page.evaluate(
          (t) =>
            [...document.querySelectorAll(`${t} thead th[data-col]`)].map((h) => ({
              key: h.dataset.col,
              label: h.textContent.replace(/\s+/g, ' ').trim(),
              documents: Number(h.dataset.total),
            })),
          m.table,
        )
        const want = exp.tech_columns?.[set] ?? []
        nCols += want.length
        if (got.length !== want.length) cols.push(`${set}: ${got.length} columns ≠ ${want.length}`)
        // The header shows the label and, after it, the column total abbreviated as in the cells.
        const labelOk = (g, w) => g.label.startsWith(w.label) && [g.label.slice(w.label.length).trim()].every((r) => r === '' || textMatchesCount(r, w.documents))
        want.forEach((w, i) => {
          const g = got[i]
          if (!g || g.key !== w.key || g.documents !== w.documents || !labelOk(g, w))
            cols.push(`${set} column ${i + 1}: ${JSON.stringify(g)} ≠ ${JSON.stringify(w)}`)
        })
      }
      for (const level of Object.keys(m.switches.level)) {
        await switchTo(page, m, 'level', level)
        const rows = await page.evaluate(
          (t) =>
            [...document.querySelectorAll(`${t} tbody th[data-row]`)].map((th) => {
              const c = th.cloneNode(true)
              for (const b of c.querySelectorAll('button')) b.remove()
              return { id: th.dataset.row, level: th.dataset.rowLevel, text: c.textContent.replace(/\s+/g, ' ').trim() }
            }),
          m.table,
        )
        const src = level === 'groups' ? ctx.grouping.groups : ctx.grouping.families
        const shown = rows.filter((r) => r.level === { groups: 'group', families: 'family' }[level])
        if (shown.length !== src.size) labels.push(`${level}: ${shown.length} rows ≠ ${src.size} in the grouping file`)
        for (const r of shown) {
          nLabels++
          const short = src.get(r.id)?.short
          const ok = short && new RegExp(`^${short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( [\\d.,]+k?)?$`).test(r.text)
          if (!ok) labels.push(`${r.level} ${r.id}: “${r.text}” ≠ “${short ?? 'not in the grouping file'}”`)
        }
      }
    })
    checks.add('tech_columns', cols.length === 0 && nCols > 0, `${nCols} column headers (families + makers: key, label, total, order), ${cols.length} differ${cols.length ? `: ${some(cols)}` : ''}`)
    checks.add('tech_labels', labels.length === 0 && nLabels > 0, `${nLabels} row labels (groups and families levels) against the grouping file, ${labels.length} differ${labels.length ? `: ${some(labels)}` : ''}`)
  } catch (err) {
    checks.add('tech_columns', false, err.message.split('\n')[0])
  }
}

/** Three group rows (the largest any-role family-column cells): the group's count is the union of its
 *  techniques' documents as the expected file says, not the sum of its expanded technique rows. */
async function checkTechUnion(checks, browser, base, exp) {
  const m = MATRICES.techniques
  const picks = (exp.tech_cells ?? [])
    .filter((c) => c.level === 'group' && c.rule === 'any' && c.columns === 'families' && c.documents > 0)
    .sort((a, b) => b.documents - a.documents)
    .slice(0, 3)
  const results = []
  try {
    await withPage(browser, base, m.hash, READY.techniques, async (page) => {
      for (const c of picks) {
        await expandTo(page, [{ id: c.row, level: 'group' }], null)
        const got = await page.evaluate(
          ([t, row, col]) => {
            const th = [...document.querySelectorAll(`${t} th[data-row-level="group"]`)].find((e) => e.dataset.row === row)
            const count = (tr) => Number([...tr.children].find((x) => x.dataset.col === col)?.dataset.count ?? NaN)
            const kids = []
            for (let n = th.closest('tr').nextElementSibling; n; n = n.nextElementSibling) {
              const h = n.querySelector('th[data-row]')
              if (!h || h.dataset.rowLevel !== 'technique') break
              kids.push({ id: h.dataset.row, count: count(n), total: Number(h.dataset.total) })
            }
            return { count: count(th.closest('tr')), total: Number(th.dataset.total), kids }
          },
          [m.table, c.row, c.col],
        )
        const sum = got.kids.reduce((n, k) => n + k.count, 0)
        const sumTotal = got.kids.reduce((n, k) => n + k.total, 0)
        const bad = []
        if (got.count !== c.documents) bad.push(`group cell ${got.count} ≠ expected union ${c.documents}`)
        if (got.total !== c.row_total) bad.push(`group total ${got.total} ≠ expected union ${c.row_total}`)
        if (got.kids.length === 0) bad.push('no technique rows under the expanded group')
        if (sum < c.documents) bad.push(`technique rows sum to ${sum}, below the union ${c.documents}`)
        results.push({ cell: `${c.row}×${c.col}`, ...got, sum, sumTotal, bad })
      }
    })
    const bad = results.filter((r) => r.bad.length)
    checks.add(
      'tech_union',
      bad.length === 0 && results.length > 0,
      results
        .map((r) =>
          r.bad.length
            ? `${r.cell}: ${r.bad.join(', ')}`
            : `${r.cell} ${r.count} = union, ${r.kids.length} technique rows sum to ${r.sum}${r.sum === r.count ? ' (disjoint)' : ''}; row total ${r.total}, rows sum to ${r.sumTotal}`,
        )
        .join('; '),
      results,
    )
  } catch (err) {
    checks.add('tech_union', false, err.message.split('\n')[0], results)
  }
}

/** The "Safety techniques" section of a document page as data. */
function readTechSection(page) {
  return page.evaluate(() => {
    const sec = document.querySelector('[data-tech-section]')
    const rows = [...sec.querySelectorAll('[data-technique]')].map((r) => ({
      slug: r.dataset.technique,
      node: r.hasAttribute('data-group-node') ? 'group' : 'technique',
      roles: Object.fromEntries([...r.querySelectorAll('[data-role][data-strength]')].map((b) => [b.dataset.role, Number(b.dataset.strength)])),
      quotes: [...r.querySelectorAll('[data-tquote]')].map((e) => ({
        text: e.textContent,
        anchored: e.dataset.anchored === 'true',
        marked: e.parentElement.textContent.includes('not found in the text'),
      })),
      flags: [...r.querySelectorAll('[data-tflag]')].map((f) => f.dataset.tflag),
      text: r.textContent,
      table: r.closest('table'),
    }))
    const tables = (node) => new Set(rows.filter((r) => r.node === node).map((r) => r.table))
    const shared = [...tables('group')].some((t) => tables('technique').has(t))
    return {
      rows: rows.map(({ table, ...r }) => r),
      groupNodesSeparate: !shared,
      unverifiedNote: !!sec.querySelector('[data-unverified-note]'),
      text: sec.textContent.replace(/\s+/g, ' '),
    }
  })
}

function compareTechDoc(want, got, g, version) {
  const bad = []
  if (!got.text.includes(`techniques taxonomy ${version}`)) bad.push(`section does not name “techniques taxonomy ${version}”`)
  const n = { rows: 0, quotes: 0, unanchored: 0, unverified: 0, groupNodes: 0 }
  const key = (r) => `${r.node}:${r.slug}`
  const byKey = (rows) => [...rows].sort((a, b) => key(a).localeCompare(key(b)))
  const ws = byKey(want.rows)
  const gs = byKey(got.rows)
  if (!sameJson(ws.map(key), gs.map(key))) bad.push(`rows ${JSON.stringify(gs.map(key))} ≠ ${JSON.stringify(ws.map(key))}`)
  ws.forEach((w, i) => {
    const r = gs[i]
    if (!r || key(r) !== key(w)) return
    n.rows++
    if (w.node === 'group') n.groupNodes++
    if (!sameJson(Object.entries(r.roles).sort(), Object.entries(w.roles).sort())) bad.push(`${w.slug} roles ${JSON.stringify(r.roles)} ≠ ${JSON.stringify(w.roles)}`)
    if (!sameJson([...r.flags].sort(), [...w.flags].sort())) bad.push(`${w.slug} flags ${JSON.stringify(r.flags)} ≠ ${JSON.stringify(w.flags)}`)
    if (w.flags.includes('quote_unverified')) n.unverified++
    if (r.quotes.length !== w.quotes.length) bad.push(`${w.slug}: ${r.quotes.length} quotes ≠ ${w.quotes.length}`)
    w.quotes.forEach((wq, j) => {
      const rq = r.quotes[j]
      if (!rq) return
      n.quotes++
      if (rq.text !== wq.text) bad.push(`${w.slug} quote ${j + 1}: ${firstDiff(rq.text, wq.text)}`)
      if (rq.anchored !== wq.anchored) bad.push(`${w.slug} quote ${j + 1}: anchored ${rq.anchored} ≠ ${wq.anchored}`)
      if (rq.marked !== !wq.anchored) bad.push(`${w.slug} quote ${j + 1}: ${wq.anchored ? 'marked' : 'not marked'} “not found in the text”`)
      if (!wq.anchored) n.unanchored++
    })
    const short = w.group ? g.groups.get(w.group)?.short : null
    if (w.node === 'technique' && short && !r.text.includes(short)) bad.push(`${w.slug}: group “${short}” not shown`)
  })
  if (!got.groupNodesSeparate) bad.push('group-node rows share a table with technique rows')
  const unverified = want.rows.some((r) => r.flags.includes('quote_unverified'))
  if (got.unverifiedNote !== unverified) bad.push(`quote_unverified note ${got.unverifiedNote ? 'shown' : 'missing'}`)
  return { bad, n }
}

async function checkTechDocuments(checks, browser, base, exp, ctx) {
  const results = []
  const n = { rows: 0, quotes: 0, unanchored: 0, unverified: 0, groupNodes: 0 }
  for (const want of exp.tech_documents ?? []) {
    try {
      const got = await withPage(browser, base, `#/doc/${want.doc_id}`, READY.doc, async (page) => {
        await act(page, { section: true })
        return readTechSection(page)
      })
      const r = compareTechDoc(want, got, ctx.grouping, exp.tech_totals.taxonomy_version)
      for (const k in n) n[k] += r.n[k]
      results.push({ doc: want.doc_id, bad: r.bad, got })
    } catch (err) {
      results.push({ doc: want.doc_id, bad: [err.message.split('\n')[0]] })
    }
  }
  const bad = results.filter((r) => r.bad.length)
  checks.add(
    'tech_documents',
    bad.length === 0 && results.length > 0,
    `${results.length} documents (section names the taxonomy version), ${n.rows} technique rows (${n.groupNodes} group-node rows, listed apart), ${n.quotes} quotes exact ` +
      `(${n.unanchored} unanchored, marked), ${n.unverified} quote_unverified rows, ${bad.length} documents differ` +
      (bad.length ? `: ${some(bad.map((r) => `${r.doc} ${some(r.bad, 2)}`))}` : ''),
    results,
  )
}

/** Three non-empty cells of the family columns (a group, a family and a technique row): the drawer
 *  lists as many documents as the cell counts, its first document shows a chip of the row, and that
 *  document's page has a model of the column (or below it) and a technique of the row. */
async function checkTechDrawer(checks, browser, base, exp, ctx) {
  const m = MATRICES.techniques
  const picks = ['group', 'family', 'technique']
    .map((lv) => (exp.tech_cells ?? []).find((c) => c.level === lv && c.rule === 'any' && c.columns === 'families' && c.col !== '_other' && c.documents > 0))
    .filter(Boolean)
  const results = []
  for (const c of picks) {
    const name = `${c.row}[${c.level}]×${c.col}`
    try {
      const got = await withPage(browser, base, m.hash, READY.techniques, async (page) => {
        await switchTo(page, m, 'level', c.level === 'family' ? 'families' : 'groups')
        await expandTo(page, c.level === 'technique' ? [{ id: c.group, level: 'group' }] : [], { id: c.row, level: c.level })
        const at = `[data-row=${q(c.row)}][data-row-level=${q(c.level)}][data-col=${q(c.col)}]`
        const count = Number(await page.getAttribute(`td${at}`, 'data-count'))
        await page.click(`td${at}`)
        const drawer = `[data-drawer]${at}`
        await page.waitForSelector(`${drawer} [data-doc-row]`, { timeout: TIMEOUT })
        const first = page.locator(`${drawer} [data-doc-row]`).first()
        return {
          count,
          drawer: Number(await page.getAttribute(drawer, 'data-count')),
          list: Number(await page.getAttribute(`${drawer} [data-total]`, 'data-total')),
          first: await first.getAttribute('data-doc-row'),
          chips: await first.locator('[data-tech-chip]').evaluateAll((es) => es.map((e) => e.dataset.techChip)),
        }
      })
      const doc = await withPage(browser, base, `#/doc/${got.first}`, READY.doc, async (page) => {
        await act(page, { section: true })
        return { models: await readDocPage(page), techs: await readTechSection(page) }
      })
      const members = techMembers(ctx.grouping, c.level, c.row)
      const sub = MATRICES.models.subtree(ctx.core, c.col)
      const model = doc.models.rows.find((r) => sub.has(r.node) && (r.roles.mentioned ?? 0) >= 1)?.node
      const tech = doc.techs.rows.find((r) => r.node === 'technique' && members.has(r.slug) && (r.roles.mentioned ?? 0) >= 1)?.slug
      const bad = []
      if (got.count !== c.documents) bad.push(`cell ${got.count} ≠ expected ${c.documents}`)
      if (got.drawer !== got.count || got.list !== got.count) bad.push(`drawer ${got.drawer}, list ${got.list}, cell ${got.count}`)
      const chip = got.chips.find((t) => members.has(t))
      if (!chip) bad.push(`first document's chips ${JSON.stringify(got.chips)} are not of the row`)
      if (!model) bad.push(`${got.first} has no model under ${c.col}`)
      if (!tech) bad.push(`${got.first} has no technique of the row`)
      results.push({ cell: name, ...got, chip, model, tech, bad })
    } catch (err) {
      results.push({ cell: name, bad: [err.message.split('\n')[0]] })
    }
  }
  const bad = results.filter((r) => r.bad.length)
  checks.add(
    'tech_drawer',
    bad.length === 0 && results.length > 0,
    results
      .map((r) => (r.bad.length ? `${r.cell}: ${r.bad.join(', ')}` : `${r.cell} ${r.count} listed, first ${r.first} (chip ${r.chip}, model ${r.model}, technique ${r.tech})`))
      .join('; '),
    results,
  )
}

// --- history: Back, Escape and Close on the drawers ------------------------------------------------------

/** Switches, expanded rows and drawer of a matrix page, for comparing before and after. */
function matrixState(page, m) {
  return page.evaluate((t) => {
    const table = document.querySelector(t)
    return {
      url: location.href,
      attrs: table ? Object.fromEntries([...table.attributes].filter((a) => a.name.startsWith('data-')).map((a) => [a.name, a.value])) : null,
      expanded: table
        ? [...table.querySelectorAll('th[data-row] button[aria-expanded="true"][aria-label^="collapse "]')]
            .map((b) => `${b.closest('th').dataset.row}/${b.closest('th').dataset.rowLevel ?? ''}`)
            .sort()
        : null,
      drawer: !!document.querySelector('[data-drawer]'),
    }
  }, m.table)
}

/** Each matrix in a non-default state with one row expanded: Back closes an open drawer and keeps the
 *  route, switches and rows (deep link, so a second Back would leave the explorer); Escape and the
 *  close button close it, and one Back afterwards goes to the previous view without reopening it. */
async function checkBack(checks, browser, base) {
  const scenarios = [
    { matrix: 'models', ready: READY.matrix, set: [['axis', 'doctypes']], nav: 'Models' },
    { matrix: 'techniques', ready: READY.techniques, set: [['columns', 'makers'], ['rule', 'used']], nav: 'Techniques' },
  ]
  for (const sc of scenarios) {
    const m = MATRICES[sc.matrix]
    const steps = []
    const bad = []
    const prepare = async (page) => {
      for (const [attr, value] of sc.set) await switchTo(page, m, attr, value)
      await page.locator(`${m.table} th[data-row] button[aria-expanded="false"][aria-label^="expand "]`).first().click()
      return matrixState(page, m)
    }
    const openDrawer = async (page) => {
      await page.locator(`${m.table} td[data-count]:not([data-count="0"])`).first().click()
      await page.waitForSelector('[data-drawer] [data-doc-row]', { timeout: TIMEOUT })
    }
    const drawerGone = (page) => page.waitForSelector('[data-drawer]', { state: 'detached', timeout: 5_000 }).then(() => true, () => false)
    const same = (a, b) => a.url === b.url && sameJson(a.attrs, b.attrs) && sameJson(a.expanded, b.expanded)
    try {
      // Back, on a deep-linked page.
      await cold(browser, base, { hash: m.hash, ready: sc.ready }, async (page) => {
        const before = await prepare(page)
        await openDrawer(page)
        await page.goBack({ timeout: 10_000 }).catch(() => null)
        const closed = await drawerGone(page)
        const after = await matrixState(page, m).catch(() => ({ url: page.url() }))
        if (!after.url?.startsWith(base)) bad.push(`Back left the explorer for ${after.url}`)
        else if (!closed) bad.push('Back did not close the drawer')
        else if (!same(before, after)) bad.push(`Back changed the view: ${JSON.stringify(before)} → ${JSON.stringify(after)}`)
        steps.push(`Back closed the drawer (${before.expanded.length} row expanded, ${sc.set.map((x) => x.join(' ')).join(', ')} kept)`)
      })
      // Escape and the close button, on a page reached from Documents.
      for (const how of ['Escape', 'close button']) {
        await cold(browser, base, { hash: '#/docs', ready: READY.docs }, async (page) => {
          await page.getByRole('navigation', { name: 'Explorer views' }).getByRole('link', { name: sc.nav, exact: true }).click()
          await page.waitForSelector(sc.ready, { timeout: TIMEOUT })
          const before = await prepare(page)
          await openDrawer(page)
          if (how === 'Escape') await page.keyboard.press('Escape')
          else await page.locator('[data-drawer]').getByRole('button', { name: /close/i }).click()
          if (!(await drawerGone(page))) return bad.push(`${how} did not close the drawer`)
          const after = await matrixState(page, m)
          if (!same(before, after)) bad.push(`${how} changed the view: ${JSON.stringify(after)}`)
          await page.goBack({ timeout: 10_000 }).catch(() => null)
          await page.waitForTimeout(300)
          const back = await page.evaluate(() => ({ hash: location.hash, drawer: !!document.querySelector('[data-drawer]') }))
          if (back.drawer || back.hash !== '#/docs') bad.push(`Back after ${how}: ${JSON.stringify(back)}, expected #/docs without a drawer`)
          await page.goForward({ timeout: 10_000 }).catch(() => null)
          await page.waitForTimeout(300)
          if (await page.locator('[data-drawer]').count()) bad.push(`Forward after ${how} reopened the drawer`)
          steps.push(`${how} closed it, one Back went to #/docs`)
        })
      }
    } catch (err) {
      bad.push(err.message.split('\n')[0])
    }
    checks.add(`back:${sc.matrix}`, bad.length === 0 && steps.length === 3, bad.length ? some(bad, 3) : steps.join('; '), { steps, bad })
  }
}

// --- layout: title row, text order, contrast ----------------------------------------------------------------

/** sRGB components 0–255 and alpha from a computed colour (`rgb()`, `rgba()` or `color(srgb …)`). */
function parseColor(s) {
  let m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(s)
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
  m = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.]+))?\)$/.exec(s)
  if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])]
  return null
}

function luminance([r, g, b]) {
  const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

/** `top` composited over `under` (both [r, g, b, a]; `under` opaque). */
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1)

function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

/** The "Dataset explorer" title, the main heading, the view menu's last item and the content column
 *  (main's content box), plus what sits before and after the view's table or list. */
function readLayout(page) {
  return page.evaluate(() => {
    const r = (e) => e && e.getBoundingClientRect()
    // The title and the "prototype" label sit in the bar beside the view menu (the site header's phone
    // panel has its own "Dataset explorer" link, which is not the title).
    const bar = document.querySelector('nav[aria-label="Explorer views"]')?.parentElement
    const title = bar && [...bar.querySelectorAll('a')].find((a) => a.textContent.trim() === 'Dataset explorer' && !a.closest('nav'))
    const main = document.querySelector('main')
    const cs = getComputedStyle(main)
    const h1 = main.querySelector('h1')
    const items = [...document.querySelectorAll('nav[aria-label="Explorer views"] a')]
    const table = main.querySelector('table[data-axis], table[data-view]')
    const list = table ?? main.querySelector('[data-doc-row]')?.parentElement ?? main.querySelector('table')
    const describedBy = table?.getAttribute('aria-describedby')
    let intro = describedBy ? document.getElementById(describedBy) : null
    if (!intro) for (let e = h1?.nextElementSibling; e && !intro; e = e.nextElementSibling) if (e.tagName === 'P') intro = e
    const before = (n) => list && n.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING
    let wordsAbove = 0
    const walk = document.createTreeWalker(main, NodeFilter.SHOW_TEXT)
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!before(n) || n.parentElement.closest('button, select, option, script, style')) continue
      if (!n.parentElement.getClientRects().length) continue
      wordsAbove += (n.textContent.match(/[\p{L}\p{N}][\p{L}\p{N}’'-]*/gu) ?? []).length
    }
    const howto = [...main.querySelectorAll('h2')].find((h) => h.textContent.trim() === 'How to read this')
    const legend = main.querySelector('.mlegend')
    const gridBox = table?.parentElement
    const proto = bar && [...bar.querySelectorAll('*')].find((e) => e.children.length === 0 && e.textContent.trim() === 'prototype')
    const bgChain = []
    for (let e = proto; e; e = e.parentElement) bgChain.push(getComputedStyle(e).backgroundColor)
    bgChain.push(getComputedStyle(document.documentElement).backgroundColor)
    return {
      title: title && { left: r(title).left, text: title.parentElement.textContent.replace(/\s+/g, ' ').trim() },
      h1: h1 && r(h1).left,
      lastItem: items.length ? r(items[items.length - 1]).right : null,
      column: { left: r(main).left + parseFloat(cs.paddingLeft), right: r(main).right - parseFloat(cs.paddingRight) },
      gridY: table ? Math.round(table.querySelector('tbody tr').getBoundingClientRect().top + window.scrollY) : null,
      intro: intro?.textContent.replace(/\s+/g, ' ').trim() ?? null,
      wordsAbove,
      howtoAfter: howto ? !before(howto) : null,
      legendGap: legend && gridBox ? Math.round(r(gridBox).top - r(legend).bottom) : null,
      legendBefore: legend ? !!before(legend) : null,
      proto: proto && { color: getComputedStyle(proto).color, bgChain },
    }
  })
}

/** At 390, 1280, 1600 and 1920 px, embedded and not, on the four views: the title row on the content
 *  column (1 px), the "prototype" label, the first grid row's position; at 1280 light (not embedded)
 *  the text order around the table and the roles legend; the label's contrast in both schemes. */
async function checkLayout(checks, browser, base, shots) {
  const views = [
    { name: 'models', hash: '#/', ready: READY.matrix, roles: true },
    { name: 'techniques', hash: '#/techniques', ready: READY.techniques },
    { name: 'docs', hash: '#/docs', ready: READY.docs },
    { name: 'verify', hash: '#/verify', ready: [READY.verify, '[data-matching]'] },
  ]
  const widths = [390, 1280, 1600, 1920]
  const row = []
  const order = []
  const grid = []
  for (const embedded of [false, true])
    for (const width of widths)
      for (const view of views) {
        const v = { width, height: width === 390 ? 844 : 900, mobile: width === 390, scheme: 'light' }
        const hash = `${embedded ? '?embed=1' : ''}${view.hash}`
        const tag = `${view.name} ${width}${embedded ? ' embedded' : ''}`
        try {
          await cold(
            browser,
            base,
            { hash, ready: view.ready },
            async (page) => {
              const l = await readLayout(page)
              if (!l.title) row.push(`${tag}: no “Dataset explorer” title`)
              else {
                if (!/^Dataset explorer prototype$/.test(l.title.text)) row.push(`${tag}: title row reads “${l.title.text}”`)
                if (Math.abs(l.title.left - l.h1) > 1) row.push(`${tag}: title left ${l.title.left} ≠ heading ${l.h1}`)
              }
              if (Math.abs(l.lastItem - l.column.right) > 1) row.push(`${tag}: last menu item right ${l.lastItem} ≠ column ${l.column.right}`)
              if (l.gridY !== null && (width === 390 || width === 1280)) grid.push(`${tag} ${l.gridY}`)
              if (width === 1280 && !embedded) {
                const sentences = l.intro ? l.intro.split(/(?<=[.!?])\s+(?=[A-Z“(])/).length : 0
                const o = { view: view.name, sentences, introWords: l.intro?.split(/\s+/).length ?? 0, wordsAbove: l.wordsAbove, howtoAfter: l.howtoAfter, legendGap: l.legendGap }
                const ob = []
                if (!l.intro || sentences > 2) ob.push(`intro has ${sentences} sentences`)
                if (['models', 'techniques'].includes(view.name)) {
                  if (l.howtoAfter !== true) ob.push(`“How to read this” ${l.howtoAfter === null ? 'missing' : 'before the table'}`)
                  if (!l.legendBefore || l.legendGap === null || l.legendGap > 40) ob.push(`legend ${l.legendGap} px from the grid`)
                }
                if (view.roles) {
                  const summary = page.locator('main details summary', { hasText: /roles and strengths/i })
                  if (!(await summary.count())) ob.push('no “roles and strengths” disclosure')
                  else {
                    await summary.first().click()
                    const text = await summary.first().locator('..').innerText()
                    const missing = ROLE_NAMES.filter((x) => !text.includes(x))
                    if (missing.length) ob.push(`roles legend lacks ${missing.join(', ')}`)
                  }
                }
                order.push({ ...o, bad: ob })
              }
              if (['models', 'techniques'].includes(view.name) && (width === 390 || width === 1280)) {
                const key = `${view.name}-${width}${embedded ? '-embedded' : ''}`
                await page.screenshot({ path: join(shots, `layout-${key}-top.png`) })
                const howto = page.getByRole('heading', { name: 'How to read this' })
                if (await howto.count()) {
                  await howto.scrollIntoViewIfNeeded()
                  await page.screenshot({ path: join(shots, `layout-${key}-below.png`) })
                }
              }
            },
            null,
            v,
          )
        } catch (err) {
          row.push(`${tag}: ${err.message.split('\n')[0]}`)
        }
      }
  checks.add(
    'titlerow',
    row.length === 0,
    row.length ? some(row, 4) : `${widths.length} widths × ${views.length} views × embedded/not: title and heading left edges, last menu item and content column right edges within 1 px`,
    row,
  )
  checks.add(
    'textorder',
    order.length === views.length && order.every((o) => !o.bad.length),
    order
      .map((o) => `${o.view}: intro ${o.sentences} sentences/${o.introWords} words, ${o.wordsAbove} words above the table` +
        `${o.howtoAfter === null ? '' : `, how-to ${o.howtoAfter ? 'after' : 'BEFORE'}`}${o.legendGap === null ? '' : `, legend gap ${o.legendGap} px`}` +
        (o.bad.length ? ` — ${o.bad.join(', ')}` : ''))
      .join('; '),
    order,
  )
  checks.add('gridrow-layout', true, `first grid row y: ${grid.join('; ')}`, grid)
  // The "prototype" label against the bar it sits on (the bar's translucent layers composited over the
  // page background), in both schemes.
  const ratios = []
  for (const scheme of ['light', 'dark']) {
    await cold(
      browser,
      base,
      { hash: '#/', ready: READY.matrix },
      async (page) => {
        const l = await readLayout(page)
        const layers = l.proto.bgChain.map(parseColor)
        const fg = parseColor(l.proto.color)
        if (!fg || layers.some((x) => !x)) return ratios.push({ scheme, ratio: null, raw: l.proto })
        let bg = [255, 255, 255, 1]
        for (const layer of layers.reverse()) bg = over(layer, bg)
        ratios.push({ scheme, ratio: contrast(over(fg, bg), bg) })
      },
      null,
      { ...VARIANTS[0], scheme },
    )
  }
  checks.add(
    'prototype-contrast',
    ratios.length === 2 && ratios.every((x) => x.ratio >= 4.5),
    ratios.map((x) => `${x.scheme} ${x.ratio === null ? `unreadable colour ${JSON.stringify(x.raw)}` : `${x.ratio.toFixed(2)}:1`}`).join(', ') + ' (≥ 4.5)',
    ratios,
  )
}

// --- embedded mode ---------------------------------------------------------------------------------------

const PARENT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Embedding test page</title>
<style>html,body{margin:0;height:100%;background:#fff}header{height:44px;box-sizing:border-box;padding:0 12px;display:flex;align-items:center;background:#20242a;color:#fff;font:14px sans-serif}iframe{display:block;border:0;width:100%;height:calc(100% - 44px)}</style>
</head><body><header>Parent page (embedding test)</header><iframe title="Dataset explorer"></iframe>
<script>document.querySelector('iframe').src = new URLSearchParams(location.search).get('src')</script>
</body></html>
`

/** A parent page on 127.0.0.1 (another origin than the preview's `localhost`), written to `dir`. */
async function startParent(dir) {
  const file = join(dir, 'parent.html')
  writeFileSync(file, PARENT_HTML)
  const srv = createHttpServer((req, res) => {
    if (new URL(req.url, 'http://x').pathname !== '/parent.html') return res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(readFileSync(file))
  })
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok))
  return { origin: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((ok) => srv.close(ok)) }
}

/** The facts of the framed explorer. */
function readFrame(frame) {
  return frame.evaluate(() => {
    const bar = document.querySelector('nav[aria-label="Explorer views"]')?.closest('div')
    const links = [...document.querySelectorAll('a[href]')]
    const outside = links.filter((a) => /^https?:/.test(a.getAttribute('href')) && new URL(a.href).origin !== location.origin)
    return {
      siteHeader: !!document.querySelector('.site-ribbon, .site-brand, nav[aria-label="Primary"]'),
      themeToggle: [...document.querySelectorAll('button')].some((b) => /switch to (dark|light) mode/i.test(b.getAttribute('aria-label') ?? '')),
      barTop: bar ? Math.round(bar.getBoundingClientRect().top + window.scrollY) : null,
      menu: !!document.querySelector('nav[aria-label="Explorer views"]'),
      dataLine: !!document.querySelector('footer [data-release]'),
      footer: !!document.querySelector('footer'),
      theme: document.documentElement.getAttribute('data-theme'),
      bg: getComputedStyle(document.body).backgroundColor,
      badExternal: outside.filter((a) => a.target !== '_blank' || !/\bnoopener\b/.test(a.rel)).map((a) => a.href),
      external: outside.length,
      badInternal: links.filter((a) => a.getAttribute('href').startsWith('#/') && a.hasAttribute('target')).map((a) => a.getAttribute('href')),
      scroll: { width: document.documentElement.scrollWidth, inner: window.innerWidth },
      hash: location.hash,
    }
  })
}

const isDark = (bg) => {
  const c = parseColor(bg)
  return c ? luminance(c) < 0.2 : null
}

/** The explorer framed by a page of another origin at `?embed=1&theme=dark`, on five routes at
 *  parent widths 1280 and 390, with the browser's scheme light; the theme messages; link targets;
 *  hash changes stay in the frame; axe inside the frame in both schemes; the response headers;
 *  `?theme=dark` at the top level is applied and not stored. */
async function checkEmbed(checks, browser, base, exp, axe, out, shots) {
  const parent = await startParent(out)
  const many = [...exp.documents].sort((a, b) => b.rows.length - a.rows.length)[0]
  const routes = [
    { name: 'models', hash: '#/', ready: READY.matrix },
    { name: 'techniques', hash: '#/techniques', ready: READY.techniques },
    { name: 'docs', hash: '#/docs', ready: READY.docs },
    { name: 'doc', hash: `#/doc/${many.doc_id}`, ready: READY.doc },
    { name: 'verify', hash: '#/verify', ready: [READY.verify, '[data-matching]'] },
  ]
  const post = (page, msg) =>
    page.evaluate((m) => document.querySelector('iframe').contentWindow.postMessage(m, '*'), msg).then(() => page.waitForTimeout(250))
  try {
    for (const r of routes) {
      const bad = new Map()
      const axeRes = []
      const note = (x, w) => bad.set(x, [...(bad.get(x) ?? []), w])
      for (const v of VARIANTS.filter((x) => x.scheme === 'light')) {
        const context = await newContext(browser, v)
        const page = await context.newPage()
        const log = watch(page)
        try {
          const src = `${base}/?embed=1&theme=dark${r.hash}`
          await page.goto(`${parent.origin}/parent.html?src=${encodeURIComponent(src)}`, { waitUntil: 'domcontentloaded', timeout: TIMEOUT })
          await page.waitForSelector('iframe', { timeout: TIMEOUT })
          let frame = null
          for (let i = 0; i < 200 && !frame; i++) {
            frame = page.frames().find((f) => f.url().startsWith(base))
            if (!frame) await page.waitForTimeout(100)
          }
          if (!frame) throw new Error('the frame did not load the explorer')
          for (const sel of [r.ready, '[data-release]'].flat()) await frame.waitForSelector(sel, { state: 'attached', timeout: TIMEOUT })
          await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})
          const f0 = await readFrame(frame)
          if (f0.siteHeader) note('site header in the frame', v.width)
          if (f0.themeToggle) note('theme toggle in the frame', v.width)
          if (f0.barTop !== 0) note(`menu bar at y=${f0.barTop}, not at the top`, v.width)
          if (!f0.menu || !f0.dataLine || !f0.footer) note(`missing: ${[!f0.menu && 'menu', !f0.dataLine && 'data line in the footer', !f0.footer && 'footer'].filter(Boolean).join(', ')}`, v.width)
          if (!isDark(f0.bg)) note(`not dark at ?theme=dark (background ${f0.bg})`, v.width)
          if (f0.badExternal.length) note(`external links without target=_blank/noopener: ${some(f0.badExternal, 2)}`, v.width)
          if (f0.badInternal.length) note(`internal links with a target: ${some(f0.badInternal, 2)}`, v.width)
          if (v.width === PHONE_WIDTH && f0.scroll.width > f0.scroll.inner) note(`horizontal scroll in the frame ${f0.scroll.width} > ${f0.scroll.inner}`, v.width)
          await page.screenshot({ path: join(shots, `embed-${r.name}-${v.width}-dark.png`) })
          if (axe) axeRes.push({ variant: `${v.width}-dark`, violations: await runAxe(frame, axe) })
          for (const msg of [{ type: 'other' }, 'tss-theme', { type: 'tss-theme', theme: 'blue' }]) {
            await post(page, msg)
            if (!isDark((await readFrame(frame)).bg)) note(`message ${JSON.stringify(msg)} changed the scheme`, v.width)
          }
          await post(page, { type: 'tss-theme', theme: 'light' })
          if (isDark((await readFrame(frame)).bg) !== false) note('message theme light did not switch to light', v.width)
          await page.screenshot({ path: join(shots, `embed-${r.name}-${v.width}-light.png`) })
          if (axe) axeRes.push({ variant: `${v.width}-light`, violations: await runAxe(frame, axe) })
          await post(page, { type: 'tss-theme', theme: 'dark' })
          if (!isDark((await readFrame(frame)).bg)) note('message theme dark did not switch back', v.width)
          // A hash change inside the frame stays inside it.
          const parentUrl = page.url()
          const target = r.name === 'docs' ? 'Models' : 'Documents'
          await frame.getByRole('navigation', { name: 'Explorer views' }).getByRole('link', { name: target, exact: true }).click()
          await frame.waitForFunction((h) => location.hash !== h, f0.hash, { timeout: 10_000 })
          if (page.url() !== parentUrl) note(`the parent's URL changed to ${page.url()}`, v.width)
          await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
        } catch (err) {
          note(err.message.split('\n')[0], v.width)
        } finally {
          log.stop()
          for (const x of [...log.console, ...log.pageErrors, ...log.failed, ...log.http]) note(x, v.width)
          await context.close()
        }
      }
      checks.add(
        `embed:${r.name}`,
        bad.size === 0,
        bad.size
          ? some([...bad].map(([x, ws]) => `${x} [${ws.join(',')}]`), 4)
          : '1280 and 390: no site header, bar at the top, menu, footer data line; dark from the query, light and back by message, other messages ignored; external links new tab + noopener; hash stays in the frame; no console message',
      )
      if (axe) {
        const failing = axeRes.some((x) => x.violations.some((y) => FAIL_AXE.has(y.id)))
        checks.add(`axe-embed:${r.name}`, !failing, axeRes.map((x) => `${x.variant}: ${x.violations.map((y) => `${y.id}×${y.nodes}`).join(', ') || 'no violations'}`).join(' | '), axeRes)
      }
    }
    // Headers of the framed document, as the local preview serves it (not the production host).
    const res = await fetch(`${base}/?embed=1&theme=dark`)
    const xfo = res.headers.get('x-frame-options')
    const csp = res.headers.get('content-security-policy')
    checks.add(
      'embed-headers',
      !xfo && !/frame-ancestors/i.test(csp ?? ''),
      `preview build: X-Frame-Options ${xfo ?? 'absent'}, Content-Security-Policy ${csp ?? 'absent'} (the deployment's headers are not checked here)`,
    )
    // `?theme=dark` at the top level: the site header stays, the scheme is dark, nothing is stored.
    await cold(browser, base, { hash: '?theme=dark#/', ready: READY.matrix }, async (page) => {
      const f = await readFrame(page.mainFrame())
      const stored = await page.evaluate(() => {
        try {
          return localStorage.getItem('tss-theme')
        } catch {
          return 'unreadable'
        }
      })
      const bad = []
      if (!f.siteHeader) bad.push('no site header')
      if (!isDark(f.bg)) bad.push(`not dark (${f.bg})`)
      if (stored !== null) bad.push(`localStorage tss-theme = ${stored}`)
      checks.add('theme-query', bad.length === 0, bad.length ? bad.join('; ') : `site header present, dark (${f.bg}), theme not stored`)
    })
  } finally {
    await parent.stop()
  }
}

// --- timing and deployment ---------------------------------------------------------------------------

/** A fresh context (cold cache) at 1280 light, `route` opened in it, then `fn(page, log)`. */
async function cold(browser, base, route, fn, before, variant = VARIANTS[0]) {
  const context = await newContext(browser, variant)
  const { page, log } = await openRoute(context, base, route, before)
  try {
    if (log.error) throw new Error(log.error)
    return fn ? await fn(page, log) : log.ms
  } finally {
    log.stop()
    await context.close()
  }
}

async function timed(fn) {
  const t0 = Date.now()
  await fn()
  return Date.now() - t0
}

async function checkTiming(checks, browser, base, exp) {
  const t = {}
  try {
    const m = MATRICES.models
    await cold(browser, base, { hash: m.hash, ready: READY.matrix }, async (page, log) => {
      t.matrix = log.ms
      t.axisSwitch = await timed(() => act(page, { set: ['models', 'axis', 'doctypes'] }))
      t.drawer = await timed(() => act(page, { drawer: true }))
    })
    t.docsFirstRows = await cold(browser, base, { hash: '#/docs', ready: '[data-doc-row]' })
    const many = [...exp.documents].sort((a, b) => b.rows.length - a.rows.length)[0]
    t.docPage = await cold(browser, base, { hash: `#/doc/${many.doc_id}`, ready: READY.doc })
    checks.add('timing', true, `1280 light, cold cache: ${Object.entries(t).map(([k, v]) => `${k} ${v} ms`).join(', ')}`, t)
  } catch (err) {
    checks.add('timing', false, `${err.message.split('\n')[0]} (so far ${JSON.stringify(t)})`, t)
  }
}

/** The technique matrix, cold: time to the table, to each switch and to a drawer; and what its first
 *  open downloads (response bodies as delivered to the page, so uncompressed, per data file). */
async function checkTechTiming(checks, browser, base) {
  const m = MATRICES.techniques
  const t = {}
  const bodies = []
  const pending = []
  const listen = (page) =>
    page.on('response', (r) => pending.push(r.body().then((b) => bodies.push({ path: new URL(r.url()).pathname, bytes: b.length }), () => {})))
  try {
    await cold(
      browser,
      base,
      { hash: m.hash, ready: READY.techniques },
      async (page, log) => {
        await Promise.all(pending)
        t.bytes = bodies.reduce((n, b) => n + b.bytes, 0)
        t.files = bodies.map((b) => ({ ...b }))
        t.matrix = log.ms
        t.levelSwitch = await timed(() => switchTo(page, m, 'level', 'families'))
        t.columnSwitch = await timed(() => switchTo(page, m, 'columns', 'makers'))
        t.ruleSwitch = await timed(() => switchTo(page, m, 'rule', 'used'))
        t.drawer = await timed(() => act(page, { drawer: true }))
      },
      listen,
    )
    // Data files by directory: `techs/` 4 files 2,723,457 B rather than four lines.
    const byDir = new Map()
    for (const f of t.files.filter((x) => x.path.includes('/data/'))) {
      const k = f.path.slice(f.path.indexOf('/data/') + 6).replace(/\/[^/]+$/, '/')
      const e = byDir.get(k) ?? { files: 0, bytes: 0 }
      byDir.set(k, { files: e.files + 1, bytes: e.bytes + f.bytes })
    }
    const dirs = [...byDir].map(([k, e]) => `${k}${e.files > 1 || k.endsWith('/') ? ` ${e.files} files` : ''} ${e.bytes.toLocaleString('en')}`)
    checks.add(
      'timing:techniques',
      true,
      `1280 light, cold cache: matrix ${t.matrix} ms, level ${t.levelSwitch} ms, columns ${t.columnSwitch} ms, rule ${t.ruleSwitch} ms, ` +
        `drawer ${t.drawer} ms; first open ${t.bytes.toLocaleString('en')} bytes uncompressed in ${t.files.length} responses; data: ${dirs.join('; ')}`,
      t,
    )
  } catch (err) {
    checks.add('timing:techniques', false, `${err.message.split('\n')[0]} (so far ${JSON.stringify({ ...t, files: undefined })})`, t)
  }
}

function checkDeploy(checks) {
  const dist = join(APP, 'dist')
  let files = 0
  let bytes = 0
  let largest = { path: null, size: 0 }
  const big = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else {
        const size = statSync(p).size
        files++
        bytes += size
        if (size > largest.size) largest = { path: relative(dist, p), size }
        if (size > MAX_FILE_BYTES) big.push(relative(dist, p))
      }
    }
  }
  walk(dist)
  checks.add(
    'deploy',
    files <= MAX_FILES && big.length === 0,
    `app/dist: ${files.toLocaleString('en')} files (limit ${MAX_FILES.toLocaleString('en')}), ${bytes.toLocaleString('en')} bytes, ` +
      `largest ${largest.path} ${largest.size.toLocaleString('en')} bytes (limit ${MAX_FILE_BYTES.toLocaleString('en')})` +
      (big.length ? `; over the limit: ${big.join(', ')}` : ''),
    { files, bytes, largest },
  )
}

// --- main --------------------------------------------------------------------------------------------

/** A name from a rendered byline: the first author link of the document with the most model rows. */
async function bylineName(browser, base, exp) {
  const many = [...exp.documents].filter((d) => d.authors > 0).sort((a, b) => b.rows.length - a.rows.length)[0]
  if (!many) return null
  return withPage(browser, base, `#/doc/${many.doc_id}`, READY.doc, (page) =>
    page.locator('[data-doc-id] a[href^="#/person/"]').first().textContent(),
  ).catch(() => null)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.expected) {
    console.log('usage: check-pages.mjs --expected FILE [--out DIR] [--base URL] [--only NAME,...] [--axe FILE]')
    console.log(`groups: ${GROUPS.join(', ')}; routes: see routeTable()`)
    if (!args.help) process.exitCode = 2
    return
  }
  const exp = JSON.parse(readFileSync(args.expected, 'utf-8'))
  const shots = join(args.out, 'shots')
  mkdirSync(shots, { recursive: true })
  const runs = (name) => !args.only || args.only.has(name)
  const checks = new Checks()
  const started = new Date().toISOString()
  const t0 = Date.now()

  const server = args.base ? { base: args.base, stop: () => {} } : await startPreview()
  const report = { started, base: server.base, expected: exp.release, localBundle: localBundle(), servedBundle: null }
  let browser
  try {
    report.servedBundle = await servedBundle(server.base)
    const distAge = Math.round((Date.now() - statSync(join(APP, 'dist', 'index.html')).mtimeMs) / 1000)
    console.log(`checking ${server.base}: bundle ${report.servedBundle} (app/dist built ${distAge}s ago), expected values for release ${exp.release}`)
    const core = await (await fetch(`${server.base}/data/core.json`)).json()
    if (!checks.add('release', core.release.id === exp.totals.release_id, `build has ${core.release.id}, expected file ${exp.totals.release_id}`)) return

    const axe = loadAxe(args.axe)
    report.axe = axe?.from ?? null
    if (axe) console.log(`axe-core from ${axe.from}`)
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
    const person = await bylineName(browser, server.base, exp)
    const routes = routeTable(exp, person).filter((r) => runs('routes') || args.only.has(r.name))
    if (!person) checks.add('person', false, 'no author link on the byline of the richest document; person route skipped')

    if (routes.length) {
      if (!axe) checks.add('axe', false, 'axe-core not found in app/node_modules and no --axe FILE given')
      const loads = (await Promise.all(VARIANTS.map((v) => sweepVariant(browser, server.base, routes, v, exp, axe, shots)))).flat()
      report.loads = loads
      reportRoutes(checks, routes, loads, new URL(server.base).host)
      const hosts = {}
      for (const l of loads) for (const [h, n] of Object.entries(l.hosts)) hosts[h] = (hosts[h] ?? 0) + n
      report.hosts = hosts
      console.log(`  ${loads.length} loads (${routes.length} routes × ${VARIANTS.length} variants), requests by host: ${JSON.stringify(hosts)}`)
      if (runs('head')) await checkHead(checks, browser, server.base, loads)
    } else if (runs('head')) await checkHead(checks, browser, server.base, [])
    if (runs('theme')) await checkTheme(checks, browser, server.base, shots)
    if (runs('nojs')) await checkNoJs(checks, browser, server.base, shots)
    // The technique checks run with `numbers`, `drawer` and `timing`, or all of them alone with `tech`.
    const tech = (group) => !!exp.tech_cells && (runs(group) || runs('tech'))
    const ctx = { core, grouping: null }
    if (exp.tech_cells) {
      try {
        ctx.grouping = readGrouping(exp.tech_totals.grouping_version)
      } catch (err) {
        checks.add('grouping', false, `grouping file for ${exp.tech_totals?.grouping_version}: ${err.message.split('\n')[0]}`)
      }
    }
    const numbers = runs('numbers')
    if (numbers || tech('numbers'))
      await checkCells(checks, browser, server.base, exp, ctx, (s) => (s.matrix === 'models' ? numbers : tech('numbers')))
    if (numbers) {
      await checkDocuments(checks, browser, server.base, exp)
      await checkModels(checks, browser, server.base, exp)
      await checkOrgs(checks, browser, server.base, exp)
      if (person) {
        const list = await withPage(browser, server.base, `#/person/${encodeURIComponent(person)}`, READY.person, readTouchList).catch((err) => ({ error: err.message }))
        const bad = list.error ? [list.error.split('\n')[0]] : touchListProblems(list, null)
        checks.add('person_list', bad.length === 0, bad.length ? bad.join('; ') : `${person}: ${list.items.length} models listed, no role badge, ordered by document count`)
      }
    }
    if (tech('numbers') && ctx.grouping) {
      await checkTechColumns(checks, browser, server.base, exp, ctx)
      await checkTechUnion(checks, browser, server.base, exp)
      await checkTechDocuments(checks, browser, server.base, exp, ctx)
    }
    if (runs('drawer')) await checkDrawer(checks, browser, server.base, exp, core)
    if (tech('drawer') && ctx.grouping) await checkTechDrawer(checks, browser, server.base, exp, ctx)
    if (runs('back')) await checkBack(checks, browser, server.base)
    if (runs('layout')) await checkLayout(checks, browser, server.base, shots)
    if (runs('embed')) await checkEmbed(checks, browser, server.base, exp, axe, args.out, shots)
    if (runs('timing')) await checkTiming(checks, browser, server.base, exp)
    if (tech('timing')) await checkTechTiming(checks, browser, server.base)
    if (runs('deploy')) checkDeploy(checks)
    // A rebuild while the sweep runs mixes two builds in one report (and the preview server answers
    // 404 while the files are replaced): the run is then void, whatever the other lines say.
    const end = await servedBundle(server.base).catch((err) => `unreachable (${err.message})`)
    checks.add(
      'build',
      end === report.servedBundle,
      end === report.servedBundle ? `${end} served from start to end` : `served ${report.servedBundle} at the start and ${end} at the end: re-run`,
    )
  } finally {
    await browser?.close()
    server.stop()
    report.seconds = Math.round((Date.now() - t0) / 1000)
    report.checks = checks.list
    writeFileSync(join(args.out, 'report.json'), JSON.stringify(report, null, 1))
  }
  const failed = checks.failed
  console.log(`\n${checks.list.length - failed.length} passed, ${failed.length} failed in ${report.seconds}s; report in ${join(args.out, 'report.json')}`)
  if (failed.length) process.exitCode = 1
}

main().catch((err) => {
  console.error(err.stack ?? err.message)
  process.exitCode = 1
})
