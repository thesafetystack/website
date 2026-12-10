// The organisation and person pages: the shared "models" summary, organisation membership through
// the vocabulary's `parent` chain with its two bases, and the author join over the bucketed index.
// Against the committed fixture (export/fixture/):
//   s0c08vy0xx2mp  deepmind_cards → Google DeepMind, a unit of Google (channel basis)
//   s05syb9m5ra6v  openai_cards → OpenAI (channel basis)
//   s01p2pa38v5dp  anthropic_alignment_blog → Anthropic (channel basis)
//   scn091mpb1e5w  Anthropic among its byline affiliations (affiliation basis)
//   s001jbmrg8nn6 and s7b1621sgc6zn share five authors (e.g. "Dawu Gu") and both name Microsoft
//   s007ezr9e45et, s00964dp0w5g4, s00tfnc81yjeq, s0cnakb7fmngb, s1ghy9300znvn: no organisation

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { nodeTouches } from '../src/NodeTouchSummary'
import { OrgPage, orgDocSet, subUnits } from '../src/OrgPage'
import { PersonView, resolveAuthorDocs } from '../src/PersonPage'
import { docInOrg, docOrgs, orgBases, orgClosure } from '../src/rollup'
import { buildVocabIndex, nodeLabel } from '../src/vocab'
import { authorDocs, core, docs, row, synthRow } from './fixture'

const ids = (rows: readonly { id: string }[]) => rows.map((d) => d.id)
const closure = orgClosure(core)
const orgHtml = (slug: string) => renderToStaticMarkup(createElement(OrgPage, { core, docs, slug }))

describe('nodeTouches', () => {
  const vocab = buildVocabIndex(core)
  const touches = nodeTouches(docs, vocab)

  it('counts the documents naming each model and carries no role', () => {
    expect(touches.find((t) => t.node === 'gemini-3.5-transcribe')).toEqual({ node: 'gemini-3.5-transcribe', docs: 1 })
    for (const t of touches) {
      expect(Object.keys(t).sort()).toEqual(['docs', 'node'])
      expect(t.docs).toBeGreaterThan(0)
      expect(t.docs, t.node).toBe(docs.filter((d) => d.r[t.node] !== undefined).length)
    }
  })

  it('is sorted by document count (most first), then by name', () => {
    expect(touches.length).toBeGreaterThan(20)
    for (let i = 1; i < touches.length; i++) {
      const [prev, cur] = [touches[i - 1], touches[i]]
      expect(cur.docs, `${cur.node} after ${prev.node}`).toBeLessThanOrEqual(prev.docs)
      if (cur.docs === prev.docs) {
        expect(nodeLabel(vocab, cur.node).localeCompare(nodeLabel(vocab, prev.node)), `${cur.node} after ${prev.node}`).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it('counts catalogue rows only, a variant-only node only when asked', () => {
    expect(row('s001jbmrg8nn6').r['llama-2']).toBeUndefined()
    // s16pact3wv21s grades llama-2 itself; s001jbmrg8nn6 names it only through its variant row.
    expect(touches.find((t) => t.node === 'llama-2')).toEqual({ node: 'llama-2', docs: 1 })
    expect(nodeTouches(docs, vocab, true).find((t) => t.node === 'llama-2')).toEqual({ node: 'llama-2', docs: 2 })
    expect(nodeTouches([row('s001jbmrg8nn6')], vocab).some((t) => t.node === 'llama-2')).toBe(false)
  })

  it('renders no role badge or role colour on the organisation and person pages, with the caption', () => {
    const section = (html: string) => {
      const m = /<section class="nodetouch">[\s\S]*?<\/section>/.exec(html)
      expect(m, 'models section').not.toBeNull()
      return m?.[0] ?? ''
    }
    const org = section(orgHtml('google'))
    expect(org).toContain('#/model/gemini-3.5-transcribe')
    expect(org).not.toMatch(/data-role=|class="rb|--pf:/)
    expect(org).toContain('not what the organisation built or did')
    const person = section(
      renderToStaticMarkup(
        createElement(PersonView, {
          name: 'Dawu Gu',
          ids: authorDocs('Dawu Gu'),
          error: null,
          personDocs: resolveAuthorDocs(authorDocs('Dawu Gu'), docs),
          vocab,
          orgName: new Map(),
        }),
      ),
    )
    expect(person).not.toMatch(/data-role=|class="rb|--pf:/)
    expect(person).toContain('not what the person built or did')
    // The list order on the page is the order of nodeTouches.
    const all = section(orgHtml('unattributed'))
    const listed = [...all.matchAll(/data-touch-node="([^"]+)" data-touch-docs="(\d+)"/g)].map((m) => Number(m[2]))
    expect(listed.length).toBeGreaterThan(1)
    expect(listed).toEqual([...listed].sort((a, b) => b - a))
  })
})

describe('organisation membership (parent chain, two bases)', () => {
  it('walks the parent chain', () => {
    expect(closure('deepmind')).toEqual(['deepmind', 'google'])
    expect(closure('university-college-london')).toEqual(['university-college-london', 'university-of-london'])
    expect(closure('openai')).toEqual(['openai'])
  })

  it('puts a unit’s documents on its parent’s page', () => {
    expect(docInOrg(row('s0c08vy0xx2mp'), 'google', closure)).toBe(true)
    expect(docInOrg(row('s0c08vy0xx2mp'), 'deepmind', closure)).toBe(true)
    expect(docInOrg(row('s0c08vy0xx2mp'), 'openai', closure)).toBe(false)
    expect(ids(orgDocSet(docs, core, 'google').rows)).toEqual(['s0c08vy0xx2mp'])
  })

  it('counts the two bases separately, and a document on both under both', () => {
    expect(orgDocSet(docs, core, 'anthropic')).toMatchObject({ channel: 1, affiliation: 1 })
    expect(ids(orgDocSet(docs, core, 'anthropic').rows)).toEqual(['s01p2pa38v5dp', 'scn091mpb1e5w'])
    expect(orgDocSet(docs, core, 'openai')).toMatchObject({ channel: 1, affiliation: 0 })
    const both = synthRow({ oc: ['deepmind'], oa: ['google-research'] })
    expect(orgBases(both, 'google', closure)).toEqual({ channel: true, affiliation: true })
    expect(orgBases(both, 'deepmind', closure)).toEqual({ channel: true, affiliation: false })
    expect(orgDocSet([both], core, 'google')).toMatchObject({ channel: 1, affiliation: 1 })
  })

  it('lists the units with documents', () => {
    expect(subUnits(docs, core, 'google')).toEqual([{ id: 'deepmind', name: core.orgs.deepmind.name, docs: 1 }])
    expect(subUnits(docs, core, 'openai')).toEqual([])
  })

  it('agrees with the matrix columns the export counted', () => {
    for (const col of core.org_columns.filter((c) => c.org)) {
      expect(orgDocSet(docs, core, col.org as string).rows.length, col.key).toBe(col.docs)
    }
  })
})

describe('OrgPage', () => {
  it('renders an organisation with its counts by basis and its units', () => {
    const html = orgHtml('google')
    expect(html).toContain('data-org="google"')
    expect(html).toContain('data-total="1"')
    expect(html).toContain('#/org/deepmind')
    expect(html).toContain('#/doc/s0c08vy0xx2mp')
    expect((html.match(/<h1/g) ?? []).length).toBe(1)
  })

  it('names the own-publication channels of an organisation', () => {
    expect(orgHtml('openai')).toContain('openai_cards')
    expect(orgHtml('anthropic')).toContain('transformer_circuits')
  })

  it('treats "unattributed" as a real page over every document with no organisation', () => {
    const html = orgHtml('unattributed')
    const none = docs.filter((d) => docOrgs(d).length === 0)
    expect(ids(none)).toEqual(['s007ezr9e45et', 's00964dp0w5g4', 's00tfnc81yjeq', 's0cnakb7fmngb', 's1a65pqs1mw6d', 's1ghy9300znvn'])
    expect(html).toContain('No organisation recorded')
    expect(html).toContain(`data-total="${none.length}"`)
    expect(html).not.toContain('data-notfound')
    for (const d of none) expect(html).toContain(`#/doc/${d.id}`)
  })

  it('the no-organisation page and the organisation pages never overlap', () => {
    const none = new Set(ids(orgDocSet(docs, core, 'unattributed').rows))
    for (const org of Object.keys(core.orgs))
      for (const d of orgDocSet(docs, core, org).rows) expect(none.has(d.id), `${d.id} on ${org}`).toBe(false)
  })

  it('is a not-found view for an id that is no organisation', () => {
    const html = orgHtml('no-such-org')
    expect(html).toContain('data-notfound')
    expect(html).toContain('no-such-org')
  })
})

describe('person page', () => {
  const vocab = buildVocabIndex(core)
  const view = (name: string, ids: string[] | null) =>
    renderToStaticMarkup(
      createElement(PersonView, {
        name,
        ids,
        error: null,
        personDocs: ids ? resolveAuthorDocs(ids, docs) : [],
        vocab,
        orgName: new Map(),
      }),
    )

  it('joins the bucketed author index against the document rows', () => {
    const list = authorDocs('Dawu Gu')
    expect(list).toEqual(['s001jbmrg8nn6', 's7b1621sgc6zn'])
    expect(ids(resolveAuthorDocs(list, docs))).toEqual(['s001jbmrg8nn6', 's7b1621sgc6zn'])
    expect(authorDocs('Nobody At All')).toEqual([])
  })

  it('drops an id the index carries that the rows do not', () => {
    expect(ids(resolveAuthorDocs(['s001jbmrg8nn6', 'sxxxxxxxxxxxx'], docs))).toEqual(['s001jbmrg8nn6'])
    expect(resolveAuthorDocs([], docs)).toEqual([])
  })

  it('renders the documents with the not-disambiguated note', () => {
    const html = view('Dawu Gu', authorDocs('Dawu Gu'))
    expect(html).toContain('not disambiguated')
    expect(html).toContain('data-total="2"')
    expect(html).toContain('#/doc/s7b1621sgc6zn')
    expect((html.match(/<h1/g) ?? []).length).toBe(1)
  })

  it('renders an absent name as the not-found view, with a single heading', () => {
    const html = view('Nobody At All', [])
    expect(html).toContain('data-notfound')
    expect(html).toContain('Nobody At All')
    expect((html.match(/<h1/g) ?? []).length).toBe(1)
  })

  it('says it is loading before the index arrives', () => {
    expect(view('Dawu Gu', null)).toContain('Loading the author index')
  })
})
