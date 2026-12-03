// Embedded mode (src/embed.ts): the query parsing, the origin test and the message validation, and what
// the shell renders with the mode on — no copy of the site ribbon, external links in a new tab, internal
// links unchanged.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { DocDetailView } from '../src/DocPage'
import { DataLine, LabelsNote, SiteFooter, SiteHeader } from '../src/PageFurniture'
import { externalLinkProps, initEmbed, isAllowedOrigin, isEmbedded, parseEmbedQuery, themeFromMessage } from '../src/embed'
import { core, detail } from './fixture'

const BASE = 'https://explorer.example/'

describe('parseEmbedQuery', () => {
  it('turns embedded mode on for embed=1 only', () => {
    expect(parseEmbedQuery(`${BASE}?embed=1`).embed).toBe(true)
    expect(parseEmbedQuery(`${BASE}?theme=dark&embed=1#/docs`).embed).toBe(true)
    expect(parseEmbedQuery(`${BASE}?embed=0`).embed).toBe(false)
    expect(parseEmbedQuery(`${BASE}?embed=true`).embed).toBe(false)
    expect(parseEmbedQuery(`${BASE}?embed`).embed).toBe(false)
    expect(parseEmbedQuery(BASE).embed).toBe(false)
    expect(parseEmbedQuery('not a url').embed).toBe(false)
  })

  it('does not read the hash part', () => {
    expect(parseEmbedQuery(`${BASE}#/?embed=1`).embed).toBe(false)
    expect(parseEmbedQuery(`${BASE}#/docs?embed=1&theme=dark`)).toEqual({ embed: false, theme: null })
  })

  it('takes theme=dark or theme=light and ignores any other value', () => {
    expect(parseEmbedQuery(`${BASE}?theme=dark`).theme).toBe('dark')
    expect(parseEmbedQuery(`${BASE}?embed=1&theme=light`).theme).toBe('light')
    for (const v of ['Dark', 'auto', 'system', '', '1']) expect(parseEmbedQuery(`${BASE}?theme=${v}`).theme, v).toBeNull()
  })
})

describe('isAllowedOrigin', () => {
  it('accepts the three forms', () => {
    expect(isAllowedOrigin('https://thesafetystack.ai')).toBe(true)
    expect(isAllowedOrigin('https://stack-model-explorer.gavento.workers.dev')).toBe(true)
    expect(isAllowedOrigin('https://a.b-c.gavento.workers.dev')).toBe(true)
    expect(isAllowedOrigin('http://127.0.0.1')).toBe(true)
    expect(isAllowedOrigin('http://127.0.0.1:8765')).toBe(true)
  })

  it('rejects look-alikes and everything else', () => {
    for (const o of [
      'https://thesafetystack.ai.evil.example',
      'https://evilgavento.workers.dev',
      'http://127.0.0.1.evil.example',
      'https://gavento.workers.dev.evil.example',
      'http://localhost:5173',
      'https://gavento.workers.dev',
      'http://thesafetystack.ai',
      'https://www.thesafetystack.ai',
      'https://thesafetystack.ai:8443',
      'https://x.gavento.workers.dev:8443',
      'https://127.0.0.1',
      'http://127.0.0.1:',
      'null',
      '',
    ])
      expect(isAllowedOrigin(o), o).toBe(false)
  })
})

describe('themeFromMessage', () => {
  it('reads exactly {type: "tss-theme", theme: "dark" | "light"}', () => {
    expect(themeFromMessage({ type: 'tss-theme', theme: 'dark' })).toBe('dark')
    expect(themeFromMessage({ type: 'tss-theme', theme: 'light' })).toBe('light')
  })

  it('ignores malformed data', () => {
    for (const d of [
      null,
      undefined,
      'tss-theme',
      '{"type":"tss-theme","theme":"dark"}',
      42,
      [],
      ['tss-theme', 'dark'],
      {},
      { type: 'tss-theme' },
      { type: 'tss-theme', theme: 'blue' },
      { type: 'tss-theme', theme: 'DARK' },
      { type: 'theme', theme: 'dark' },
      { theme: 'dark' },
    ])
      expect(themeFromMessage(d), JSON.stringify(d)).toBeNull()
  })
})

describe('the shell in embedded mode', () => {
  afterEach(() => {
    initEmbed(BASE)
  })
  const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el)

  it('leaves out the site ribbon and keeps the explorer bar', () => {
    initEmbed(`${BASE}?embed=1`)
    expect(isEmbedded()).toBe(true)
    const html = render(createElement(SiteHeader, { route: { view: 'matrix' } }))
    expect(html).not.toContain('site-ribbon')
    expect(html).not.toContain('site-brand')
    expect(html).not.toContain('site-theme-btn')
    expect(html).not.toContain('Menu</button>')
    expect(html).toContain('<div class="xbar"><div class="xbar-in"><p class="toolname"><a href="#/">Dataset explorer</a> <span class="prototype">prototype</span></p>')
    expect(html).toMatch(/<nav class="xnav" aria-label="Explorer views"><a href="#\/" aria-current="page">Models<\/a><a href="#\/techniques">Techniques<\/a><a href="#\/docs">Documents<\/a><a href="#\/verify">Spot-check<\/a><\/nav>/)
    // the page footer keeps its provenance line in embedded mode
    expect(render(createElement(SiteFooter, { core, route: { view: 'notfound', hash: '#/x' } }))).toMatch(
      /<footer[^>]*><div class="xprov"><p class="dataline" data-release="release-2026-11-22"/,
    )
    initEmbed(BASE)
    expect(render(createElement(SiteHeader, { route: { view: 'matrix' } }))).toContain('site-ribbon')
  })

  it('opens every external link in a new tab, mail and internal links unchanged', () => {
    initEmbed(`${BASE}?embed=1`)
    expect(externalLinkProps()).toEqual({ target: '_blank', rel: 'noopener noreferrer' })
    const html = [
      render(createElement(SiteFooter, { core })),
      render(createElement(DataLine, { core })),
      render(createElement(LabelsNote, { core })),
      render(createElement(DocDetailView, { core, doc: detail('s0156s3wvbxtc') })),
    ].join('\n')
    const anchors = html.match(/<a [^>]*>/g) ?? []
    const external = anchors.filter((a) => /href="https?:/.test(a))
    expect(external.length).toBeGreaterThan(10)
    for (const a of external) {
      expect(a, a).toContain('target="_blank"')
      expect(a, a).toMatch(/rel="noopener noreferrer"/)
    }
    for (const a of anchors.filter((x) => /href="(#|mailto:)/.test(x))) expect(a, a).not.toContain('target=')
    initEmbed(BASE)
    expect(externalLinkProps()).toEqual({})
    expect(render(createElement(SiteFooter, { core }))).not.toContain('target="_blank"')
  })
})

describe('index.html', () => {
  const html = readFileSync(join(__dirname, '../index.html'), 'utf8')

  it('lets the page be framed: no frame-ancestors policy, no frame-busting', () => {
    expect(html).not.toMatch(/frame-ancestors|Content-Security-Policy|X-Frame-Options/i)
    expect(html).not.toMatch(/top\s*!==?\s*self|window\.top|parent\.location/)
  })

  it('pre-paints the query theme first, the stored one otherwise, and marks embedded mode', () => {
    const script = /<script>(\(function\(\)\{[^<]*)<\/script>/.exec(html)?.[1] ?? ''
    expect(script).toContain("q.get('theme')")
    expect(script).toContain("q.get('embed')==='1'")
    expect(script).toContain("localStorage.getItem('tss-theme')")
    // run it against a fake document and storage
    const run = (search: string, stored: string | null) => {
      const attrs: Record<string, string> = {}
      const documentElement = { setAttribute: (k: string, v: string) => (attrs[k] = v) }
      new Function('document', 'location', 'localStorage', 'URLSearchParams', script)(
        { documentElement },
        { search },
        { getItem: () => stored },
        URLSearchParams,
      )
      return attrs
    }
    expect(run('?theme=dark', 'light')).toEqual({ 'data-theme': 'dark' })
    expect(run('?theme=purple', 'light')).toEqual({ 'data-theme': 'light' })
    expect(run('', null)).toEqual({})
    expect(run('?embed=1&theme=light', 'dark')).toEqual({ 'data-embed': '', 'data-theme': 'light' })
    expect(run('?embed=0', null)).toEqual({})
  })
})
