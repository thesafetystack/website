#!/usr/bin/env node
// Full-page screenshots of every page of the explorer, for reviewing the UI without running it.
//
// This exists because "does it look right" is not a question the test suite can answer: the render
// smoke test proves the pages emit the right markup, and says nothing about a badge row overflowing
// its cell or a column of dead space down the right of the matrix. Shots are the review surface for
// that, and the loop it supports is: change something, re-shoot, LOOK, fix.
//
//   node scripts/screenshot.mjs                     # spawns `vite preview` on the built dist/
//   node scripts/screenshot.mjs --base http://…     # shoots an already-running server instead
//   node scripts/screenshot.mjs --only matrix,docs  # a subset, by shot name
//
// It builds NOTHING. `pnpm build` first, or the shots are of the previous build — which is the one
// failure mode of this script that produces plausible-looking wrong output, so it says out loud
// which dist/ it is serving and how old it is.
//
// It is also the route sweep: every console error or warning, every failed request and every request
// to a host other than the one served is reported, and any of them makes the exit code 1.
//
// Chromium comes from `pnpm exec playwright install chromium`. If that download is blocked, set
// CHROMIUM_PATH=/usr/bin/chromium (or any Chrome/Chromium binary) and the script uses it instead.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OUT = resolve(APP, '..', 'shots')
const VIEWPORT = { width: 1440, height: 900 }

// Real ids from app/public/data (release 2026-11-22) — a shot of a synthetic id proves nothing about
// the real corpus.
//
//  - MANY_DOC gives 155 catalogue models a role, with variant models and flagged rejections: the
//    long end of the document page;
//  - EVIDENCE_DOC gives 30 models a role, with variant models and all-zero candidates of several
//    flag kinds: a typical rich page, shot with its evidence expanded;
//  - STAND_IN_DOC carries a stand-in annotation (provenance override);
//  - MISSING_DOC is a well-formed id that is in no bucket;
//  - `gpt` is the largest family, `gpt-4o` a leaf model with a release date and no children;
//  - the person has 40 documents, so the author page is a full one rather than a stub.
const MANY_DOC = 'sab9vfxpj1d5p'
const EVIDENCE_DOC = 's53xgdpcrw358'
const STAND_IN_DOC = 'scn091mpb1e5w'
const MISSING_DOC = 'szzzzzzzzzzzz'
const PERSON = 'J. Zico Kolter'

/** name → hash route. The name is the PNG's basename and the `--only` key. */
const SHOTS = [
  { name: 'matrix', hash: '#/' },
  { name: 'matrix-drawer', hash: '#/', drawer: true },
  { name: 'matrix-doctypes', hash: '#/', axis: 'document types' },
  { name: 'matrix-orgs', hash: '#/', axis: 'organisations' },
  { name: 'docs', hash: '#/docs' },
  { name: 'doc-many', hash: `#/doc/${MANY_DOC}` },
  { name: 'doc-evidence', hash: `#/doc/${EVIDENCE_DOC}`, openDetails: true },
  { name: 'doc-stand-in', hash: `#/doc/${STAND_IN_DOC}` },
  { name: 'doc-missing', hash: `#/doc/${MISSING_DOC}`, expect: '[data-notfound]' },
  { name: 'model-gpt', hash: '#/model/gpt' },
  { name: 'model-gpt-4o', hash: '#/model/gpt-4o' },
  { name: 'org-openai', hash: '#/org/openai' },
  { name: 'org-deepmind', hash: '#/org/deepmind' },
  { name: 'org-unattributed', hash: '#/org/unattributed' },
  { name: 'person', hash: `#/person/${encodeURIComponent(PERSON)}` },
  { name: 'verify', hash: '#/verify' },
  { name: 'unknown-route', hash: '#/no-such-page', expect: '[data-notfound]' },
]

function parseArgs(argv) {
  const args = { base: null, out: DEFAULT_OUT, only: null }
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split('=')
    const value = inline ?? argv[++i]
    if (flag === '--base') args.base = value.replace(/\/$/, '')
    else if (flag === '--out') args.out = resolve(value)
    else if (flag === '--only') args.only = new Set(value.split(','))
    else if (flag === '--help' || flag === '-h') args.help = true
    else throw new Error(`unknown argument: ${argv[i]}`)
  }
  return args
}

/** Wait until `url` answers, or give up — a preview server that never came up must be an error and
 *  not a page of screenshots of a connection-refused page. */
async function waitForServer(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) })
      if (res.ok) return
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`no server at ${url} after ${timeoutMs}ms`)
}

/** The bundle filename this checkout's `dist/index.html` loads — the identity of the build. */
function localBundle() {
  const html = readFileSync(join(APP, 'dist', 'index.html'), 'utf-8')
  return /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html)?.[1] ?? null
}

/** Refuse to shoot a server that is not serving THIS build.
 *
 *  Learned the hard way: the first run of this script picked a fixed port, `vite preview` failed
 *  with "port already in use", and the fetch that followed was answered by a DIFFERENT checkout's
 *  preview server left running on that port. Nine screenshots of somebody else's build, all of them
 *  plausible. A shot of the wrong app is worse than no shot, so this is a hard error. */
async function assertSameBuild(base) {
  const want = localBundle()
  if (!want) {
    console.warn('  (no hashed bundle in dist/index.html — skipping the build-identity check)')
    return
  }
  const html = await (await fetch(base, { signal: AbortSignal.timeout(5_000) })).text()
  const got = /assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(html)?.[1] ?? null
  if (got === want) return
  throw new Error(
    `${base} is serving ${got ?? 'an unhashed/dev bundle'}, but this checkout built ${want}.\n` +
      'Something else is on that port, or --base points at another copy of the app. Refusing to shoot it.',
  )
}

/** A port the OS says is free. Racy in principle, but the build-identity check above is what makes
 *  a lost race an error instead of a wrong screenshot. */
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

/** `vite preview` on the built `dist/`, killed on the way out. */
async function startPreview() {
  const dist = join(APP, 'dist')
  if (!existsSync(join(dist, 'index.html'))) {
    throw new Error(`no build at ${dist} — run \`pnpm build\` first (this script does not build)`)
  }
  const age = Math.round((Date.now() - statSync(join(dist, 'index.html')).mtimeMs) / 1000)
  console.log(
    `serving ${dist} (${localBundle()}, built ${age}s ago, ` +
      `${readdirSync(join(dist, 'assets')).length} assets)`,
  )
  const port = await freePort()
  const proc = spawn(
    'node',
    [join(APP, 'node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(port), '--strictPort'],
    { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  proc.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`))
  let died = null
  proc.on('exit', (code) => {
    died = `vite preview exited with code ${code} before it could be shot`
  })
  const base = `http://localhost:${port}`
  await waitForServer(base)
  if (died) throw new Error(died)
  return { base, stop: () => proc.kill('SIGTERM') }
}

/** Chromium: the Playwright download by default, a system binary when CHROMIUM_PATH is set. */
async function launch() {
  const executablePath = process.env.CHROMIUM_PATH
  try {
    return await chromium.launch(executablePath ? { executablePath } : {})
  } catch (err) {
    throw new Error(
      `could not launch chromium (${err.message.split('\n')[0]}).\n` +
        'Run `pnpm exec playwright install chromium`, or point CHROMIUM_PATH at a system Chrome/Chromium.',
    )
  }
}

/** One page: navigate, wait for the app to have painted something real, optionally open the matrix
 *  drawer, shoot. Returns what happened so the caller can report a shot that silently rendered the
 *  loading state. */
async function shoot(page, base, shot, outDir) {
  const url = `${base}/${shot.hash}`
  // A full load per shot: going from one hash route to another is a same-document navigation, which
  // resolves at once and would let the wait below see the PREVIOUS view's heading.
  await page.goto('about:blank')
  await page.goto(url, { waitUntil: 'networkidle' })
  // The app fetches core.json (and, per route, the document rows, a detail bucket or verify.json)
  // after mount, showing a `.loading` note meanwhile. Every loading note has to clear and the view's
  // heading has to be there, or the shot is a picture of the word "Loading".
  await page.waitForFunction(
    () => !!document.querySelector('main h1') && !document.querySelector('main .loading'),
    null,
    { timeout: 30_000 },
  )
  const expectMissing = shot.expect ? (await page.locator(shot.expect).count()) === 0 : false
  await page.waitForTimeout(300) // let the virtualised doc list settle

  let note = ''
  if (shot.openDetails) {
    // The evidence quotes are collapsed by default (they are long); a shot of nine closed triangles
    // says nothing about how a quote and its role chips actually sit together.
    const n = await page.locator('details').evaluateAll((nodes) => {
      for (const d of nodes) d.open = true
      return nodes.length
    })
    await page.waitForTimeout(200)
    note = ` (${n} details expanded)`
  }
  if (shot.axis) {
    // The column axis is component state, not a route, so the only way to shoot one is to click its
    // chip.
    await page.getByRole('button', { name: shot.axis, exact: true }).click()
    await page.waitForSelector(`table[data-axis]`, { timeout: 10_000 })
    await page.waitForTimeout(400)
    note = ` (${shot.axis} axis)`
  }
  if (shot.drawer) {
    // The first painted cell — `.mc.empty` cells are not clickable and open nothing.
    const cell = page.locator('td[data-count]').first()
    await cell.click()
    await page.waitForSelector('[data-drawer]', { timeout: 10_000 })
    await page.waitForTimeout(300)
    note = ' (cell drawer open)'
  }

  const file = join(outDir, `${shot.name}.png`)
  await page.screenshot({ path: file, fullPage: true })
  const error = await page.locator('.err').count()
  const size = statSync(file).size
  const title = await page.title()
  console.log(
    `  ${shot.name.padEnd(17)} ${shot.hash.padEnd(30)} ${String(Math.round(size / 1024)).padStart(5)} kB  “${title}”${note}` +
      (error ? '  ⚠ page is in its error state' : '') +
      (expectMissing ? `  ⚠ expected ${shot.expect}` : ''),
  )
  return { name: shot.name, error: error > 0, expectMissing }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: screenshot.mjs [--base URL] [--out DIR] [--only name,name]')
    console.log(`shots: ${SHOTS.map((s) => s.name).join(', ')}`)
    return
  }

  const shots = args.only ? SHOTS.filter((s) => args.only.has(s.name)) : SHOTS
  if (shots.length === 0) throw new Error(`--only matched no shot; known: ${SHOTS.map((s) => s.name).join(', ')}`)
  mkdirSync(args.out, { recursive: true })

  const server = args.base ? { base: args.base, stop: () => {} } : await startPreview()
  await assertSameBuild(server.base)
  const browser = await launch()
  const failures = []
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const ownHost = new URL(server.base).host
    const hosts = new Map()
    page.on('pageerror', (e) => failures.push(`${page.url()}: uncaught ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') failures.push(`${page.url()}: console ${m.type()}: ${m.text()}`)
    })
    page.on('requestfailed', (r) => failures.push(`${page.url()}: request failed ${r.url()} (${r.failure()?.errorText})`))
    page.on('response', (r) => {
      if (r.status() >= 400) failures.push(`${page.url()}: HTTP ${r.status()} for ${r.url()}`)
    })
    page.on('request', (r) => {
      const host = new URL(r.url()).host
      hosts.set(host, (hosts.get(host) ?? 0) + 1)
    })
    console.log(`shooting ${shots.length} pages at ${server.base} into ${args.out}`)
    for (const shot of shots) {
      const result = await shoot(page, server.base, shot, args.out)
      if (result.error) failures.push(`${result.name}: rendered the error state`)
      if (result.expectMissing) failures.push(`${result.name}: ${shot.expect} not on the page`)
    }
    console.log(`requests by host: ${[...hosts].map(([h, n]) => `${h} ${n}`).join(', ')}`)
    for (const host of hosts.keys()) if (host !== ownHost) failures.push(`request to another host: ${host}`)
  } finally {
    await browser.close()
    server.stop()
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} problem(s):`)
    for (const f of failures) console.error(`  ${f}`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err.message)
  process.exitCode = 1
})
