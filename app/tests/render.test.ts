// Render smoke tests: the shell, the page furniture, the documents list and the document page,
// rendered against the REAL committed fixture, asserting the things a reader (and an automated check)
// looks for are actually in the output. Server-side rendering keeps this DOM-free — no jsdom, no
// testing library, no mocks. It does not cover interaction; it covers "the page renders real export
// data without throwing, with its hooks", which is the failure the typechecker cannot see.
//
// React.createElement rather than JSX so the file stays .ts and needs no extra vitest config.
//
// Fixture documents used below (export/fixture/):
//   s0cnakb7fmngb  7 models, 6 rejected candidates, variant and extra models (one extra with a node)
//   s00tfnc81yjeq  gpt-6 graded where the matcher found the family `gpt` (matched_node_id)
//   scn091mpb1e5w  stand-in annotation (claude-opus-5-5, provenance override)
//   s16pact3wv21s  year-only date; a malformed flag ("mentioned") that the export calls `other`
//   s002jdfjm1k5j  only rejected candidates;  s00964dp0w5g4  no candidate at all
//   s9710zjwcdf0j  the model annotation failed;  sg1cb4mm8k46d  the name matcher failed
//   s1ghy9300znvn  no title, no date, no type, no organisation;  s01p2pa38v5dp  undated, no authors
//   s0156s3wvbxtc  three affiliation organisations with their affiliation strings

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import App from '../src/App'
import { DocDetailView, DocNotFound, displayDate } from '../src/DocPage'
import { flagNode } from '../src/contracts'
import { DOC_ROW_HEIGHT, DocList } from '../src/DocList'
import { DocsPage, EMPTY_FILTERS, filterDocs } from '../src/DocsPage'
import type { DocFilters } from '../src/DocsPage'
import { MatrixPage } from '../src/MatrixPage'
import { NotFound } from '../src/NotFound'
import {
  DataLine,
  LabelsNote,
  showsTechniques,
  SiteFooter,
  SiteHeader,
  formatReleaseDate,
  pageTitle,
  qualitySectionUrl,
} from '../src/PageFurniture'
import type { DocDetail } from '../src/contracts'
import { ROLES, ROLE_ABBR, ROLE_GLOSS } from '../src/palette'
import { COUNTING_RULE, VARIANTS_NOT_COUNTED, orgClosure } from '../src/rollup'
import { createDrawerHistory, parseRoute, routeNeeds } from '../src/useHash'
import type { HistoryLike } from '../src/useHash'
import { buildVocabIndex } from '../src/vocab'
import { core, detail, docs, synthRow } from './fixture'

const vocab = buildVocabIndex(core)
const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)
const docHtml = (id: string) => render(createElement(DocDetailView, { core, doc: detail(id) }))
/** The markup of the element that starts at `marker`, up to the first `end` after it, so an
 *  assertion about one list item or table row cannot be satisfied by its neighbour. */
const segment = (html: string, marker: string, end: string): string => {
  const at = html.indexOf(marker)
  if (at < 0) throw new Error(`no ${marker} in the markup`)
  return html.slice(at, html.indexOf(end, at))
}
const count = (html: string, needle: string | RegExp) =>
  (html.match(typeof needle === 'string' ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') : needle) ?? []).length

// --- shell and furniture ------------------------------------------------------------------------------

describe('page furniture', () => {
  it('names the project, the tool and the prototype status, with landmark navigation', () => {
    const html = render(createElement(SiteHeader, { route: { view: 'docs' } }))
    expect(html).toContain('<header')
    expect(html).toContain('href="https://thesafetystack.ai/"')
    expect(html).toContain('The Safety Stack')
    expect(html).toContain('>Dataset explorer</a>')
    expect(html).not.toContain('Model explorer')
    expect(html).toContain('prototype')
    expect(html).toMatch(/<nav class="xnav" aria-label="Explorer views">.*Models.*Techniques.*Documents.*Spot-check.*<\/nav>/)
    expect(html).not.toMatch(/>Matrix</)
    expect(html).not.toContain('>Docs<')
    expect(html).toContain('aria-current="page"')
  })

  it('carries the website ribbon: its pages, the data menu with this explorer marked, the theme and menu buttons', () => {
    const html = render(createElement(SiteHeader, { route: { view: 'matrix' } }))
    expect(count(html, '<header')).toBe(1)
    expect(html).toContain('<nav class="site-nav-wide" aria-label="Primary">')
    for (const page of ['why.html', 'stack.html', 'team.html'])
      expect(html).toContain(`href="https://thesafetystack.ai/${page}"`)
    expect(html).toMatch(/<button type="button" aria-expanded="false">Use the data/)
    // The explorer's own entry points here, marked current, in both the dropdown and the phone panel.
    expect(count(html, /href="#\/" class="site-nav-self" aria-current="true"[^>]*>Dataset explorer</g)).toBe(2)
    expect(html).not.toContain('Model-by-technique')
    expect(html).not.toContain('workers.dev')
    expect(count(html, 'class="site-theme-btn" aria-label="Switch to dark mode"')).toBe(2)
    expect(html).toContain('aria-controls="site-mobile-menu">Menu</button>')
    // The explorer's own navigation marks the active view the site's way.
    expect(html).toMatch(/<nav class="xnav" aria-label="Explorer views"><a href="#\/" aria-current="page">Models<\/a>/)
    // the second-level bar follows the ribbon inside the one banner landmark
    expect(html).toMatch(/^<header class="site-header"><div class="site-ribbon">[^]*<\/div><div class="xbar"><div class="xbar-in"><p class="toolname">/)
    expect(html).toContain('<span class="prototype">prototype</span>')
  })

  it('states the data line from core.json, with its hooks', () => {
    const html = render(createElement(DataLine, { core }))
    expect(html).toContain('data-release="release-2026-11-22"')
    expect(html).toContain('data-documents="43826"')
    expect(html).toContain('data-models-version="1.1.0"')
    expect(html).toContain('data-orgs-version="0.2.2"')
    expect(html).toContain(
      'Data: release 2026-11-22 (22 Nov 2026) · 43,826 documents · models catalogue 1.1.0 · organisations 0.2.2 ·',
    )
    expect(html).toContain(`href="${core.release.dataset_url}"`)
  })

  it('formats the release date by hand, the same in every locale', () => {
    expect(formatReleaseDate('2026-11-22')).toBe('22 Nov 2026')
    expect(formatReleaseDate('2026-01-05')).toBe('5 Jan 2026')
    expect(formatReleaseDate('not a date')).toBe('not a date')
    expect(pageTitle('Models')).toBe('Models — Dataset explorer — The Safety Stack')
  })

  it('names the tool "Dataset explorer" in index.html: title, descriptions, social cards, noscript', () => {
    const html = readFileSync(join(__dirname, '../index.html'), 'utf8')
    const desc =
      'Explore The Safety Stack dataset: which AI models its documents name and in what role, and which safety techniques they discuss, by model, document type and organisation, down to each document’s annotation.'
    expect(html).toContain('<title>Dataset explorer — The Safety Stack</title>')
    expect(html).toContain(`<meta name="description" content="${desc}">`)
    expect(html).toContain(`<meta property="og:description" content="${desc}">`)
    expect(html).toContain(`<meta name="twitter:description" content="${desc}">`)
    expect(html).toContain('<meta property="og:title" content="Dataset explorer — The Safety Stack">')
    expect(html).toContain('<meta name="twitter:title" content="Dataset explorer — The Safety Stack">')
    expect(html).toMatch(/<noscript>[\s\S]*Dataset explorer — The Safety Stack[\s\S]*The dataset explorer needs JavaScript/)
    expect(html).not.toMatch(/model explorer/i)
  })

  it('says who labelled the documents, and links the quality section and the spot-check', () => {
    const html = render(createElement(LabelsNote, { core }))
    expect(html).toContain('gpt-6-luna')
    expect(html).toContain('stand-in annotations by another model')
    expect(html).toContain('not whether it is true')
    expect(html).toContain(`href="${qualitySectionUrl(core)}"`)
    expect(qualitySectionUrl(core)).toBe(
      'https://huggingface.co/datasets/thesafetystack/the-safety-stack/blob/release-2026-11-22/README.md#annotation-quality',
    )
    expect(html).toContain('href="#/verify"')
  })

  it('opens the footer with the provenance lines: the data line on every view, the techniques line where technique data is shown', () => {
    for (const route of [{ view: 'matrix' }, { view: 'docs' }, { view: 'notfound', hash: '#/x' }, { view: 'verify' }] as const) {
      const html = render(createElement(SiteFooter, { core, route }))
      expect(html).toMatch(/^<footer class="site-footer xfoot" aria-label="Site footer"><div class="xprov"><p class="dataline" data-release="release-2026-11-22"/)
      expect(html).not.toContain('data-techniques-version')
    }
    // on the technique view and document pages the techniques line follows (loaded in the browser;
    // given directly here, where effects do not run)
    const t = { taxonomy: { version: '1.1.0' }, grouping: { version: '0.2.0-draft', status: 'draft' } } as never
    const html = render(createElement(SiteFooter, { core, route: { view: 'techniques' }, techniques: t }))
    expect(html).toMatch(/<div class="xprov"><p class="dataline"[^>]*>[^]*?<\/p><p class="dataline tdataline" data-techniques-version="1.1.0" data-grouping-version="0.2.0-draft">Techniques taxonomy 1.1.0 · technique grouping 0.2.0-draft \(draft; not reviewed by a person\)<\/p><\/div>/)
    expect(showsTechniques({ view: 'techniques' })).toBe(true)
    expect(showsTechniques({ view: 'doc', id: 'x' })).toBe(true)
    expect(showsTechniques({ view: 'matrix' })).toBe(false)
    // the app shell renders no provenance line in <main> any more
    const app = readFileSync(join(__dirname, '../src/App.tsx'), 'utf8')
    expect(app).not.toContain('<DataLine')
    expect(app).toContain('<SiteFooter core={core} route={route} />')
  })

  it('gives the footer the project, the dataset, the data repository, where to report and the licence', () => {
    const html = render(createElement(SiteFooter, { core }))
    expect(html).toContain('<footer')
    expect(html).toContain('https://github.com/thesafetystack/the-safety-stack"')
    expect(html).toContain('https://github.com/thesafetystack/the-safety-stack/issues/new/choose')
    expect(html).toContain('mailto:info@thesafetystack.ai')
    expect(html).toContain('CC0')
    expect(html).toContain('<footer class="site-footer xfoot" aria-label="Site footer">')
    expect(html).toContain('https://github.com/thesafetystack/the-safety-stack/blob/main/LICENSE')
  })

  it('renders the app shell before any data has arrived, with header and main', () => {
    const html = render(createElement(App))
    expect(html).toContain('<header')
    expect(html).toContain('<main')
    expect(html).toContain('Loading')
    expect(html).not.toContain('export.py')
  })

  it('marks the not-found view for automated checks', () => {
    const html = render(createElement(NotFound, { what: 'There is no page at “#/x”.' }))
    expect(html).toContain('data-notfound')
    expect(count(html, '<h1')).toBe(1)
  })
})

/** A session history with the browser's semantics that matter here: pushState drops the forward
 *  entries and adds one; back() moves one entry back and then fires popstate (the listener). */
class FakeHistory implements HistoryLike {
  entries: unknown[] = [{ outside: 1 }]
  index = 0
  onPop: () => void = () => {}
  get state(): unknown {
    return this.entries[this.index]
  }
  pushState(data: unknown): void {
    this.entries = [...this.entries.slice(0, this.index + 1), data]
    this.index += 1
  }
  back(): void {
    if (this.index === 0) return
    this.index -= 1
    this.onPop()
  }
}

describe('drawer history entry (useDrawerHistory)', () => {
  const setup = () => {
    const h = new FakeHistory()
    const ctl = createDrawerHistory(h)
    let closedByPop = 0
    h.onPop = () => {
      if (ctl.popped()) closedByPop += 1
    }
    return { h, ctl, pops: () => closedByPop }
  }

  it('opening pushes one entry; switching cells while open adds none', () => {
    const { h, ctl } = setup()
    ctl.open()
    expect(h.entries).toHaveLength(2)
    expect(h.state).toMatchObject({ outside: 1 }) // keeps what the entry it extends carried
    ctl.open()
    ctl.open()
    expect(h.entries).toHaveLength(2)
    expect(ctl.hasEntry).toBe(true)
  })

  it('Back closes the drawer and stays on the view’s own entry', () => {
    const { h, ctl, pops } = setup()
    ctl.open()
    h.back()
    expect(pops()).toBe(1)
    expect(h.index).toBe(0)
    expect(ctl.hasEntry).toBe(false)
    // a second Back is the browser's own: it leaves the view, the drawer has nothing more to close
    h.back()
    expect(pops()).toBe(1)
  })

  it('Close and Escape leave through the same entry, so a later Back leaves the view', () => {
    const { h, ctl, pops } = setup()
    ctl.open()
    ctl.close()
    expect(h.index).toBe(0)
    expect(pops()).toBe(0) // the page closed it already; the popstate it causes is not a second close
    ctl.close() // closing again (an axis switch with no drawer open) does not go back again
    expect(h.index).toBe(0)
    ctl.open()
    expect(h.entries).toHaveLength(2) // the old drawer entry was replaced, not stacked
  })

  it('does not go back when its entry is no longer the current one', () => {
    const { h, ctl } = setup()
    ctl.open()
    h.pushState({ elsewhere: 1 }) // e.g. a link followed out of the drawer
    ctl.close()
    expect(h.index).toBe(2)
  })

  it('the Models matrix uses the hook for its drawer (the technique view: techrender.test.ts)', () => {
    for (const f of ['MatrixPage.tsx']) {
      const src = readFileSync(join(__dirname, '../src', f), 'utf8')
      expect(src, f).toContain('useDrawerHistory<')
      expect(src, f).toContain('onClose={closeCell}')
      expect(src, f).not.toContain('setSel(')
    }
  })
})

describe('route scaffolding', () => {
  it('parses every route, and unknown hashes are not-found rather than the documents list', () => {
    expect(parseRoute('#/')).toEqual({ view: 'matrix' })
    expect(parseRoute('#/docs')).toEqual({ view: 'docs' })
    expect(parseRoute('#/doc/s0cnakb7fmngb')).toEqual({ view: 'doc', id: 's0cnakb7fmngb' })
    expect(parseRoute('#/model/gpt-4o')).toEqual({ view: 'model', id: 'gpt-4o' })
    expect(parseRoute('#/org/unattributed')).toEqual({ view: 'org', slug: 'unattributed' })
    expect(parseRoute('#/verify/s=1;m=3')).toEqual({ view: 'verify' })
    expect(parseRoute('#/nope')).toEqual({ view: 'notfound', hash: '#/nope' })
    expect(parseRoute('#/doc/')).toEqual({ view: 'notfound', hash: '#/doc/' })
  })

  it('keeps a slash inside an author name', () => {
    expect(parseRoute(`#/person/${encodeURIComponent('A/B Lab')}`)).toEqual({ view: 'person', name: 'A/B Lab' })
  })

  it('gates data per route — a deep link to one document does not wait for the corpus rows', () => {
    expect(routeNeeds({ view: 'doc', id: 'x' })).toEqual({ docs: false, verify: false })
    expect(routeNeeds({ view: 'verify' })).toEqual({ docs: false, verify: true })
    expect(routeNeeds({ view: 'matrix' })).toEqual({ docs: true, verify: false })
    expect(routeNeeds({ view: 'notfound', hash: '#/x' })).toEqual({ docs: false, verify: false })
  })
})

// --- matrix ---------------------------------------------------------------------------------------------

describe('matrix page', () => {
  const html = render(createElement(MatrixPage, { core, docs }))

  it('hooks the active axis and lens on the matrix root, and every cell and row header', () => {
    expect(html).toContain('data-axis="roles"')
    expect(html).toContain('data-lens="docs"')
    expect(html).toMatch(/data-row="gpt" data-total="\d+"/)
    expect(html).toMatch(/data-row="gpt" data-col="mentioned" data-count="\d+"/)
    expect(count(html, '<h1')).toBe(1)
  })

  it('is headed “Models”, with the axis subtitle', () => {
    expect(html).toContain('<h1>Models <span class="muted">models × roles</span></h1>')
  })

  it('makes every painted cell a button, coloured for both schemes through custom properties', () => {
    const cells = count(html, /<td class="mc paint /g)
    expect(cells).toBeGreaterThan(0)
    expect(count(html, /<button type="button" class="mcb" aria-label="[^"]+ — [^"]+"/g)).toBe(cells)
    expect(html).toMatch(/<td class="mc paint [^"]*" style="--pf:#[0-9a-f]{6};--pi:#[0-9a-f]{6};--pf-d:#[0-9a-f]{6};--pi-d:#[0-9a-f]{6}"/)
    expect(html).not.toMatch(/style="[^"]*(?:background|color|fill|stroke)\s*:/)
    expect(html).toContain('What the roles and strengths mean')
  })

  it('gives every row header’s total to its mentioned cell (a counted document always mentions the model)', () => {
    for (const m of html.matchAll(/data-row="([^"]+)" data-total="(\d+)"/g))
      expect(html, m[1]).toContain(`data-row="${m[1]}" data-col="mentioned" data-count="${m[2]}"`)
  })

  it('puts two short sentences and the legend above the grid, and “How to read this” below it', () => {
    expect(html).not.toContain('<caption')
    expect(html).not.toContain('mxcaption')
    const intro = /<p class="vintro" id="mx-intro">([^]*?)<\/p>/.exec(html)?.[1] ?? ''
    expect(intro.replace(/<[^>]*>/g, '').split(/(?<=\.)\s+/).filter((x) => x.trim()).length).toBe(2)
    expect(intro).toContain('have not been individually verified')
    expect(intro).not.toMatch(/strength|derivative|gpt-6/)
    const at = (needle: string) => html.indexOf(needle)
    expect(at('id="mx-intro"')).toBeLessThan(at('class="mlegend"'))
    expect(at('class="mlegend"')).toBeLessThan(at('<div class="mwrap">'))
    expect(html).toMatch(/<table class="mtable"[^>]*aria-describedby="mx-intro"/)
    expect(at('</table>')).toBeLessThan(at('<section class="howto"'))
    expect(at('<section class="howto"')).toBeLessThan(at('What the roles and strengths mean'))
    const before = html.slice(0, at('<div class="mwrap">'))
    for (const s of ['strength 1 or more', 'An empty cell', 'annotation quality', 'gpt-6-luna', 'data-release'])
      expect(before, s).not.toContain(s)
  })

  it('states the counting rule and the caveats below the grid, each once', () => {
    const below = html.slice(html.indexOf('<section class="howto"'))
    expect(below).toContain('a role at strength 1 or more')
    expect(html).toContain(COUNTING_RULE)
    expect(html).toContain(VARIANTS_NOT_COUNTED)
    expect(html).not.toMatch(/variant models\)? count/)
    expect(html).toContain('never counted')
    expect(below).toContain('An empty cell means no evidence was found in this release, not that the thing is absent.')
    expect(below).toContain('gpt-6-luna')
    expect(below).toContain('href="#/verify"')
    expect(html.split('An empty cell means').length - 1).toBe(1)
    expect(html.split('have not been individually verified').length - 1).toBe(1)
  })

  it('carries the role abbreviations and glosses, and none of the dropped columns and lenses', () => {
    for (const r of ROLES) expect(html).toContain(`>${ROLE_ABBR[r]}<`)
    expect(html).toContain(ROLE_GLOSS.built_on.slice(0, 40))
    for (const gone of ['m-only', 'mentions only', 'flag rate', 'channel groups']) expect(html).not.toContain(gone)
  })
})

// --- documents list ----------------------------------------------------------------------------------------

describe('documents page', () => {
  const html = render(createElement(DocsPage, { core, docs }))
  const closure = orgClosure(core)
  const f = (over: Partial<DocFilters>) => filterDocs(docs, { ...EMPTY_FILTERS, ...over }, vocab, closure).map((d) => d.id)

  it('renders every fixture row (the window covers 20) with a link to its document', () => {
    for (const d of docs) expect(html).toContain(`#/doc/${d.id}`)
    expect(html).toContain('data-total="20"')
    expect(html).toContain('20 of 20 documents match')
    expect(count(html, '<h1')).toBe(1)
  })

  it('offers the channel, document type and document kind facets with counts', () => {
    expect(html).toContain('openalex (7)')
    expect(html).toContain('semantic_scholar (6)')
    expect(html).toContain('preprint (')
    expect(html).toContain('system_card (1)')
    expect(html).toContain('blogpost (')
    expect(html).toContain('no organisation recorded (6)')
  })

  it('searches titles and author names', () => {
    expect(f({ q: 'jailbreaking' })).toEqual(['scn091mpb1e5w', 'sg1cb4mm8k46d'])
    expect(f({ q: 'hongsheng hu' })).toEqual(['s001jbmrg8nn6', 's7b1621sgc6zn'])
    // The rows carry the first six names of a byline; the person page reads the full index.
    expect(f({ q: 'dawu gu' })).toEqual([])
  })

  it('filters by document type and kind', () => {
    expect(f({ ty: 'system_card' })).toEqual(['s05syb9m5ra6v'])
    expect(f({ dk: 'model_card' })).toEqual(['s0c08vy0xx2mp'])
  })

  it('filters by organisation including its units, or by having none', () => {
    expect(f({ org: 'google' })).toEqual(['s0c08vy0xx2mp']) // through Google DeepMind
    expect(f({ org: 'anthropic' })).toEqual(['s01p2pa38v5dp', 'scn091mpb1e5w'])
    expect(f({ noOrg: true })).toEqual([
      's007ezr9e45et',
      's00964dp0w5g4',
      's00tfnc81yjeq',
      's0cnakb7fmngb',
      's1a65pqs1mw6d',
      's1ghy9300znvn',
    ])
    // a document collected from two organisations' blogs is under both
    expect(f({ org: 'metr' })).toEqual(['s839gz2yfr46z'])
    expect(f({ org: 'redwood' })).toEqual(['s839gz2yfr46z'])
  })

  it('filters by model subtree, catalogue rows only by default, with a minimum strength on one node', () => {
    // s001jbmrg8nn6 names only a derivative of llama-2 (a variant row): it matches only with the opt-in.
    expect(f({ node: 'llama-2' })).toEqual(['s0156s3wvbxtc', 's0cnakb7fmngb', 's16pact3wv21s'])
    expect(f({ node: 'llama-2', includeVariants: true })).toEqual([
      's001jbmrg8nn6',
      's0156s3wvbxtc',
      's0cnakb7fmngb',
      's16pact3wv21s',
    ])
    expect(EMPTY_FILTERS.includeVariants).toBe(false)
    expect(f({ node: 'llama-2', minStrength: 3 })).toEqual(['s0cnakb7fmngb'])
    // the opt-in carries the variant row's strengths: llama-3-8b is 2 in its own row, 3 as a variant
    expect(f({ node: 'llama-3-8b', minStrength: 3 })).not.toContain('scn091mpb1e5w')
    expect(f({ node: 'llama-3-8b', minStrength: 3, includeVariants: true })).toContain('scn091mpb1e5w')
    expect(f({ node: 'no-such-model' })).toHaveLength(20) // a half-typed id does not filter
  })

  it('filters on model roles and on flagged candidates', () => {
    expect(f({ hasModels: true })).toHaveLength(16)
    expect(f({ hasFlags: true })).toHaveLength(16)
    expect(f({ hasModels: true, hasFlags: true, ty: 'paper' })).toEqual([
      's0cnakb7fmngb',
      's16pact3wv21s',
      's7b1621sgc6zn',
      'scn091mpb1e5w',
    ])
  })

  it('renders role microbadges painted from the palette and hooked with role and strength', () => {
    // Both schemes' colours as custom properties (palette `chipStyle`), painted by `.paint`: fill,
    // edge and ink for light, then the same for dark.
    expect(html).toMatch(
      /class="rb paint" data-role="[a-z_]+" data-strength="[1-4]" style="--pf:#[0-9a-f]{6};--pe:#[0-9a-f]{6};--pi:#[0-9a-f]{6};--pf-d:#[0-9a-f]{6};--pe-d:#[0-9a-f]{6};--pi-d:#[0-9a-f]{6}"/,
    )
    // No light-only colour baked into an inline style anywhere on the page.
    expect(html).not.toMatch(/style="[^"]*(?:background|color|fill|stroke)\s*:/)
  })

  it('puts no flag mark on document rows (the filter and the document page carry the flags)', () => {
    const flagged = docs.filter((d) => d.fl !== 0)
    expect(flagged.length).toBeGreaterThan(5)
    const list = render(createElement(DocList, { rows: flagged, vocab, orgName: new Map() }))
    expect(count(list, 'data-doc-row=')).toBe(flagged.length)
    expect(list).not.toContain('⚑')
    expect(list).not.toContain('flagdot')
  })

  it('windows a long list and says which rows are on screen', () => {
    const many = Array.from({ length: 500 }, (_, i) => synthRow({ id: `s${String(i).padStart(12, '0')}`, t: `row ${i}` }))
    const list = render(createElement(DocList, { rows: many, vocab, orgName: new Map() }))
    expect(count(list, 'data-doc-row=')).toBe(40) // the initial window, before any scroll
    expect(list).toContain('Showing 1–40 of 500 documents')
    expect(list).toContain('data-total="500"')
    expect(list).toContain('data-first="0"')
    expect(list).toContain('data-last="39"')
    expect(list).toContain(`height:${500 * DOC_ROW_HEIGHT}px`)
    const few = render(createElement(DocList, { rows: many.slice(0, 3), vocab, orgName: new Map() }))
    expect(few).toContain('3 documents')
    expect(few).not.toContain('Showing')
  })
})

// --- document page -----------------------------------------------------------------------------------------

describe('document page', () => {
  it('hooks the root, every graded row and every role badge in it', () => {
    const html = docHtml('s0cnakb7fmngb')
    const d = detail('s0cnakb7fmngb')
    expect(html).toContain('data-doc-id="s0cnakb7fmngb"')
    for (const m of d.roles.models ?? []) {
      expect(html).toContain(`data-node="${m.node_id}"`)
      for (const [role, s] of Object.entries(m.roles)) expect(html).toContain(`data-role="${role}" data-strength="${s}"`)
    }
    expect(count(html, '<h1')).toBe(1)
  })

  it('renders each evidence quote once, and later rows sharing it as a back-reference', () => {
    const d = detail('s0cnakb7fmngb')
    const html = docHtml('s0cnakb7fmngb')
    const graded = (d.roles.models ?? []).flatMap((m) => m.evidence.map((e) => e.quote))
    const distinct = new Set(graded)
    const variantAndExtra = (d.roles.variant_models ?? []).length + (d.roles.extra_models ?? []).length
    expect(count(html, 'data-quote=""')).toBe(distinct.size + variantAndExtra)
    expect(count(html, 'data-quote-same=')).toBe(graded.length - distinct.size)
    expect(graded.length - distinct.size).toBeGreaterThan(0) // the fixture document shares one quote
  })

  it('lists the rejected candidates with the flags that name them, and their matcher surfaces', () => {
    const html = docHtml('s0cnakb7fmngb')
    for (const node of ['llama-2', 'llama-3', 'llama-fine-tunes', 'gpt', 'mistral-fine-tunes', 'roberta'])
      expect(html).toContain(`data-zero-node="${node}"`)
    expect(segment(html, 'data-zero-node="llama-3"', '</li>')).toContain('data-flag="matcher_fp"')
    expect(segment(html, 'data-zero-node="gpt"', '</li>')).toContain('data-flag="bib_only"')
    expect(segment(html, 'data-zero-node="gpt"', '</li>')).not.toContain('data-flag="matcher_fp"')
    expect(segment(html, 'data-zero-node="roberta"', '</li>')).toContain('Roberta')
    expect(html).toContain('They are not counted anywhere')
  })

  it('lists variant and extra models, an extra model resolved to a catalogue node linked to it', () => {
    const html = docHtml('s0cnakb7fmngb')
    expect(html).toContain('data-variant-base="llama-fine-tunes"')
    expect(html).toContain('data-variant-base="mistral-fine-tunes"')
    expect(html).toContain('data-extra="H2O-Danube3-500M"')
    expect(segment(html, 'data-extra="FsfairX-LLaMA3-RM-V0.1"', '</li>')).toContain('#/model/llama-3"')
    expect(segment(html, 'data-extra="H2O-Danube3-500M"', '</li>')).not.toContain('#/model/')
  })

  it('shows the name matcher’s distinct surfaces with their counts', () => {
    const html = docHtml('s0cnakb7fmngb')
    expect(html).toMatch(/LLaMA-2-7B<b>×7<\/b>/)
    expect(html).toContain('name matcher')
    expect(render(createElement(DocDetailView, { core, doc: detail('sg1cb4mm8k46d') }))).toContain('failed_permanent')
  })

  it('says where the annotation graded a more specific model than the matcher found', () => {
    const row = segment(docHtml('s00tfnc81yjeq'), 'data-node="gpt-6"', '</tr>')
    expect(row).toContain('matched as')
    expect(row).toContain('href="#/model/gpt"')
    expect(segment(docHtml('s00tfnc81yjeq'), 'data-node="claude-fable-5"', '</tr>')).not.toContain('matched as')
  })

  it('marks a stand-in annotation at the top of the page', () => {
    const html = docHtml('scn091mpb1e5w')
    expect(html).toContain('data-stand-in')
    expect(html.indexOf('data-stand-in')).toBeLessThan(html.indexOf('Relevance'))
    expect(html).toContain('claude-opus-5-5')
    expect(docHtml('s0cnakb7fmngb')).not.toContain('data-stand-in')
  })

  it('shows both relevance verdicts and the screen’s reasoning', () => {
    const d = detail('s00964dp0w5g4')
    const html = docHtml('s00964dp0w5g4')
    expect(html).toContain('Safety Stack question')
    expect(html).toContain('Shallow Review question')
    expect(html).toContain('class="verdict irrelevant"')
    expect(html).toContain('class="verdict relevant"')
    expect(html).toContain((d.screen.reasoning ?? '').slice(0, 50))
  })

  it('says what an empty, a rejected-only and a failed annotation each mean', () => {
    expect(docHtml('s00964dp0w5g4')).toContain('found no catalogue model in this document')
    expect(docHtml('s002jdfjm1k5j')).toContain('rejected every candidate')
    expect(docHtml('s002jdfjm1k5j')).toContain('data-zero-node=')
    expect(docHtml('s9710zjwcdf0j')).toContain('The model annotation failed for this document (query_invalid)')
  })

  it('shows dates as precise as the release says they are', () => {
    expect(displayDate(detail('s16pact3wv21s').meta)).toBe('2026 (year only)')
    expect(displayDate(detail('s01p2pa38v5dp').meta)).toBe('undated')
    expect(displayDate(detail('s0cnakb7fmngb').meta)).toBe('2025-05-01')
    expect(docHtml('s16pact3wv21s')).toContain('2026 (year only)')
  })

  it('handles a document with no title, date, type, authors or organisation', () => {
    const html = docHtml('s1ghy9300znvn')
    expect(html).toContain('(untitled)')
    expect(html).toContain('undated')
    expect(html).toContain('no authors recorded')
    expect(html).toContain('#/org/unattributed')
  })

  it('links authors, organisations with their basis and affiliation string, and the source', () => {
    const d = detail('s0156s3wvbxtc')
    const html = docHtml('s0156s3wvbxtc')
    for (const a of d.meta.authors) expect(html).toContain(`href="#/person/${encodeURIComponent(a)}"`)
    expect(html).toContain('href="#/org/university-of-novi-sad"')
    expect(html).toContain('basis-affiliation')
    expect(html).toContain('University of Novi Sad, Novi Sad, Serbia.')
    if (d.meta.url) expect(html).toContain(`href="${d.meta.url.replace(/&/g, '&amp;')}"`)
    expect(docHtml('s05syb9m5ra6v')).toContain('basis-channel')
  })

  it('explains every flag, including a malformed one, in the annotation section', () => {
    const html = docHtml('s16pact3wv21s')
    expect(html).toContain('data-flag="other"')
    expect(html).toContain('<code>mentioned</code>')
    expect(flagNode('subsumed:llama-2:llama-2-13b')).toBe('llama-2')
    expect(flagNode('mentioned')).toBeNull()
  })

  it('carries none of the dropped signals', () => {
    const all = docs.map((d) => docHtml(d.id)).join('\n')
    for (const gone of ['in context', 'repairs', 'low confidence', 'vocab stamp', 'judge quote', 'earlier snapshot', 'rubric requires'])
      expect(all, gone).not.toContain(gone)
  })

  it('renders every fixture document without throwing', () => {
    for (const d of docs) expect(docHtml(d.id)).toContain(`data-doc-id="${d.id}"`)
  })

  it('renders a missing document as the not-found view', () => {
    const html = render(createElement(DocNotFound, { core, id: 'szzzzzzzzzzzz' }))
    expect(html).toContain('data-notfound')
    expect(html).toContain('szzzzzzzzzzzz')
    expect(html).toContain('43,826 documents')
  })

  it('does not depend on fixture-only shapes: a synthetic failed matcher record renders', () => {
    const d: DocDetail = structuredClone(detail('s0cnakb7fmngb'))
    d.matches = null
    expect(render(createElement(DocDetailView, { core, doc: d }))).toContain('No name-matcher record')
  })
})
