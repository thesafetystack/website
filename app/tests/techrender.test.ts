// Render checks for the #/techniques view and the document page's "Safety techniques" section,
// through `renderToStaticMarkup` on the committed fixture (no DOM; effects do not run, so the
// loading components render their loading state and the views are tested through their pure parts).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DocDetailView } from '../src/DocPage'
import { SiteHeader, pageTitle } from '../src/PageFurniture'
import { TechDetailView, TechDocSection, UNANCHORED_NOTE, UNVERIFIED_NOTE } from '../src/TechDocSection'
import { TechniquesPage, TechniquesView } from '../src/TechniquesPage'

/** The view's one wording for empty cells, spelled out here rather than imported, so a change of the
 *  constant shows. */
const EMPTY_CELL_TEXT = 'no documents were found in this release'
import { parseRoute, routeNeeds } from '../src/useHash'
import { core, detail, docs } from './fixture'
import { techDetail, techRows, techniques } from './techFixture'

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length
/** The visible text, roughly: tags and attribute values out. */
const textOf = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&#x27;|&quot;|&amp;/g, ' ')

const view = (initial = {}) => render(createElement(TechniquesView, { core, docs, techniques, techRows, initial }))

describe('#/techniques route and navigation', () => {
  it('parses, needs the document rows, and is in the explorer navigation after Models', () => {
    expect(parseRoute('#/techniques')).toEqual({ view: 'techniques' })
    expect(routeNeeds({ view: 'techniques' })).toEqual({ docs: true, verify: false })
    const html = render(createElement(SiteHeader, { route: { view: 'techniques' } }))
    expect(html).toMatch(/<nav class="xnav" aria-label="Explorer views"><a href="#\/">Models<\/a><a href="#\/techniques" aria-current="page">Techniques<\/a>/)
    expect(pageTitle('Techniques')).toBe('Techniques — Dataset explorer — The Safety Stack')
  })

  it('the page renders a loading state until its own files arrive', () => {
    const html = render(createElement(TechniquesPage, { core, docs }))
    expect(html).toContain('role="status"')
    expect(html).toContain('Loading the technique rows')
  })
})

describe('the technique matrix', () => {
  const html = view()

  it('carries the hooks for automated checks, at the default settings', () => {
    expect(html).toContain('data-view="techniques" data-level="groups" data-columns="families" data-rule="any"')
    expect(count(html, /<th class="mrh" scope="row"[^>]*data-row-level="group"/g)).toBe(techniques.groups.length)
    expect(count(html, /<th class="mrh" scope="row"[^>]*data-row-level="kind"/g)).toBe(3)
    expect(count(html, /<th scope="col" class="mch"[^>]*data-col="[^"]+" data-total="\d+"/g)).toBe(13)
    expect(html).toContain('data-col="gpt"')
    expect(html).toContain('data-col="_other"')
  })

  it('states what a cell is and is not, the draft status and the versions', () => {
    const t = textOf(html).replace(/\s+/g, ' ')
    for (const s of [
      'discuss both a model of the column and a technique of the row',
      'not evidence that the technique was applied to that model or deployed by its maker',
      'every combination of a document’s models and techniques is counted, so one document can appear in many cells',
      'Counts follow how much is published about a model or a technique',
      'An empty cell means no documents were found in this release, not that nothing is done',
      'The rows are an editorial grouping of the project’s technique taxonomy',
      'a draft that no person has reviewed, and not part of the taxonomy itself',
      `grouping ${techniques.grouping.version} for taxonomy ${techniques.taxonomy.version}`,
      'have not been individually verified',
      'quote_unverified',
    ]) {
      expect(t, s).toContain(s)
    }
    // the five statements of the old caption, one wording each, once on the page
    for (const s of [
      'discuss both a model of the column and a technique of the row',
      'not evidence that the technique was applied to that model or deployed by its maker',
      'a draft that no person has reviewed, and not part of the taxonomy itself',
      'Counts follow how much is published',
      'An empty cell means',
    ])
      expect(t.split(s).length - 1, s).toBe(1)
    // the provenance line is in the page footer now, not on the view
    expect(html).not.toContain('data-techniques-version')
  })

  it('names empty cells “no documents were found in this release”, in the tooltip and the accessible text', () => {
    const empties = html.match(/<td class="mc empty"[^>]*data-count="0"[^>]*>.*?<\/td>/g) ?? []
    expect(empties.length).toBeGreaterThan(10)
    for (const td of empties) {
      expect(td).toMatch(new RegExp(`title="[^"]*${EMPTY_CELL_TEXT}"`))
      expect(td).toContain(`<span class="tsr">`)
      expect(textOf(td)).toContain(EMPTY_CELL_TEXT)
    }
  })

  it('opens its drawer through the shared history hook, so Back closes it', () => {
    const src = readFileSync(join(__dirname, '../src/TechniquesPage.tsx'), 'utf8')
    expect(src).toContain('useDrawerHistory<')
    expect(src).toContain('onClose={closeCell}')
    expect(src).not.toContain('setSel(')
  })

  it('puts two short sentences and the legend above the grid, and “How to read this” below it', () => {
    expect(html).not.toContain('<caption')
    expect(html).not.toContain('mxcaption')
    const intro = /<p class="vintro" id="tx-intro">([^]*?)<\/p>/.exec(html)?.[1] ?? ''
    expect(textOf(intro).split(/(?<=\.)\s+/).filter((x) => x.trim()).length).toBeLessThanOrEqual(2)
    expect(intro).not.toMatch(/strength|quote_unverified|gpt-6/)
    const at = (needle: string) => html.indexOf(needle)
    expect(at('id="tx-intro"')).toBeLessThan(at('class="mlegend"'))
    expect(at('class="mlegend"')).toBeLessThan(at('<div class="mwrap">'))
    expect(html).toMatch(/<table class="mtable"[^>]*aria-describedby="tx-intro"/)
    expect(at('</table>')).toBeLessThan(at('<section class="howto"'))
    expect(html).toMatch(/<section class="howto" aria-labelledby="howto-h"><h2 id="howto-h">How to read this<\/h2>/)
    // the full column rule from techniques.json stays on the page, in the section's disclosure
    const howto = html.slice(at('<section class="howto"'))
    expect(howto).toContain(techniques.model_columns.rule.replace(/'/g, '&#x27;').slice(0, 80))
    // nothing of the old long texts before the grid
    const before = textOf(html.slice(0, at('<div class="mwrap">')))
    for (const s of ['Counts follow', 'An empty cell', 'editorial grouping', 'annotation quality', 'gpt-6-luna'])
      expect(before, s).not.toContain(s)
  })

  it('words empty cells one way on the page: no empty-cell sentence from the shared reading note', () => {
    for (const h of [html, view({ set: 'makers', rule: 'used' })]) {
      const t = textOf(h).replace(/\s+/g, ' ')
      expect(t).not.toContain('no evidence was found')
      expect(t).not.toContain('no documents found in this release')
      expect(t).toContain(`An empty cell means ${EMPTY_CELL_TEXT}, not that nothing is done`)
      expect(t).toContain('have not been individually verified')
      expect(t).toContain('gpt-6-luna') // the labelling model, by name, in "How to read this"
    }
  })

  it('says in the details that “used in own work” leaves out quote_unverified rows and “any role” keeps them', () => {
    const t = textOf(html).replace(/\s+/g, ' ')
    expect(t).toContain('count under “Any role” and are left out under “Used in own work”')
  })

  it('shows no ratio, percentage or “x of y” figure', () => {
    for (const h of [html, view({ level: 'families', set: 'makers', rule: 'used' })]) {
      const t = textOf(h)
      expect(t).not.toMatch(/\d\s*%/)
      expect(t).not.toMatch(/covered/i)
      expect(t).not.toMatch(/\d[\d,]*\s+of\s+\d/)
      expect(t).not.toMatch(/\d\s*\/\s*\d/)
    }
  })

  it('every painted cell is a button whose name starts with its visible count', () => {
    const cells = html.match(/<td class="mc paint[^"]*"[^>]*data-count="(\d+)"[^>]*><button[^>]*aria-label="([^"]*)"[^>]*>([^<]*)<\/button>/g) ?? []
    expect(cells.length).toBeGreaterThan(20)
    for (const c of cells) {
      const m = /aria-label="([^"]*)"[^>]*>([^<]*)<\/button>/.exec(c)!
      expect(m[1].startsWith(m[2])).toBe(true)
    }
    expect(html).not.toMatch(/style="[^"]*(background|color):/)
  })

  it('the families level shows 18 family rows; an expanded family shows its groups', () => {
    const fam = techniques.families[1]
    const h = view({ level: 'families', expanded: [`family:${fam.id}`] })
    expect(h).toContain('data-level="families"')
    expect(count(h, /<th class="mrh" scope="row"[^>]*data-row-level="family"/g)).toBe(18)
    expect(count(h, /<th class="mrh" scope="row"[^>]*data-row-level="group"/g)).toBe(
      techniques.groups.filter((g) => g.family === fam.id).length,
    )
  })

  it('makers columns and the used rule switch the hooks and the columns', () => {
    const h = view({ set: 'makers', rule: 'used' })
    expect(h).toContain('data-columns="makers" data-rule="used"')
    expect(count(h, /<th scope="col" class="mch"/g)).toBe(11)
    expect(h).toContain('data-col="openai"')
    expect(textOf(h).replace(/\s+/g, ' ')).toContain('under “Used in own work” when its own work uses it (strength 2 or more of 4)')
  })

  it('row headers give each group’s name and definition to keyboard users (an “i” button)', () => {
    const g = techniques.groups[0]
    const closed = view()
    expect(closed).toMatch(/<button type="button" class="mtw tinfo" aria-expanded="false"/)
    expect(closed).toContain(`title="${g.name.replace('&', '&amp;')}`)
    expect(count(closed, /class="mtw tinfo"/g)).toBe(techniques.groups.length)
    // the button's accessible name starts with its visible "i"
    expect(closed).toMatch(/class="mtw tinfo"[^>]*>i<span class="tsr"> about the group /)
  })
})

describe('the document page section', () => {
  it('the document page mounts the section, which renders its loading state first', () => {
    const html = render(createElement(DocDetailView, { core, doc: detail('sg1cb4mm8k46d') }))
    expect(html).toContain('data-tech-section="" data-state="loading"')
    expect(html).toContain('Safety techniques')
    expect(render(createElement(TechDocSection, { id: 'sg1cb4mm8k46d' }))).toContain('Loading the technique annotation')
  })

  it('lists technique rows with group, role badges and quotes; group-node rows apart', () => {
    const d = techDetail('sg1cb4mm8k46d')
    const html = render(createElement(TechDetailView, { detail: d, techniques }))
    const own = (d.techniques ?? []).filter((r) => r.node === 'technique')
    const generic = (d.techniques ?? []).filter((r) => r.node === 'group')
    expect(generic.length).toBeGreaterThan(0)
    expect(count(html, /<tr data-technique="[^"]+">/g)).toBe(own.length)
    expect(count(html, /<tr data-technique="[^"]+" data-group-node="">/g)).toBe(generic.length)
    expect(html).toContain('Generic mentions of a field')
    expect(count(html, /data-tquote=""/g)).toBe((d.techniques ?? []).reduce((a, r) => a + r.quotes.length, 0))
    const first = own[0]
    const group = techniques.groups.find((g) => g.id === techniques.techniques.find((t) => t.id === first.slug)?.group)
    expect(html).toContain(`${group?.short.replace('&', '&amp;')} · `)
    expect(html).toMatch(/<span class="rb paint" data-role="mentioned" data-strength="[1-4]"/)
  })

  it('marks quote_unverified rows and unanchored quotes with the release’s explanation', () => {
    const d = techDetail('s007ezr9e45et')
    const html = render(createElement(TechDetailView, { detail: d, techniques }))
    expect(html).toContain('data-tflag="quote_unverified"')
    expect(textOf(html)).toContain(UNVERIFIED_NOTE.slice(0, 40))
    const anyUnanchored = (d.techniques ?? []).some((r) => r.quotes.some((q) => !q.anchored))
    if (anyUnanchored) {
      expect(html).toContain('data-anchored="false"')
      expect(textOf(html)).toContain(UNANCHORED_NOTE.slice(0, 30))
    }
  })

  it('names the techniques taxonomy version the release ships, next to the grouping version', () => {
    const html = render(createElement(TechDetailView, { detail: techDetail('sg1cb4mm8k46d'), techniques }))
    const intro = /<p class="tnote">([\s\S]*?)<\/p>/.exec(html)?.[1] ?? ''
    const t = textOf(intro).replace(/\s+/g, ' ')
    expect(t).toContain(`(techniques taxonomy ${techniques.taxonomy.version})`)
    expect(t).toContain(`(grouping ${techniques.grouping.version})`)
    expect(techniques.taxonomy.version).toBe('1.1.0')
  })

  it('says so for a failed annotation and for a document without techniques', () => {
    const failed = render(createElement(TechDetailView, { detail: techDetail('s9710zjwcdf0j'), techniques }))
    expect(failed).toContain('The technique annotation failed for this document')
    const none = render(createElement(TechDetailView, { detail: techDetail('s008jm8xtfzmh'), techniques }))
    expect(none).toContain('found no technique of the taxonomy')
  })
})
