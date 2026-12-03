// palette.ts is the single colour/role authority (DESIGN §4) and every aggregate view in later
// waves picks a cell colour via rolePrecedence. These tests pin the precedence order and the
// strength ramp — the two things a careless edit would quietly invert.

import { readFileSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FLAG_KINDS } from '../src/contracts'
import {
  INK_DARK,
  INK_LIGHT,
  ROLES,
  ROLE_ABBR,
  ROLE_BY_CODE,
  ROLE_CODE,
  FLAG_GLOSS,
  FLAG_LABEL,
  ROLE_GLOSS,
  ROLE_HUE,
  ROLE_PRECEDENCE,
  STRENGTH_GLOSS,
  STRENGTH_LABEL,
  AA_MARK,
  AA_TEXT,
  DENSITY_HUE,
  INKS,
  PAGES,
  PAPER,
  ROLE_CHIP_INK_DARK,
  ROLE_HUE_DARK,
  SCHEMES,
  cellStyle,
  chipStyle,
  compositeOn,
  compositeOnWhite,
  contrastRatio,
  markStyle,
  readableFill,
  roleCell,
  roleHue,
  roleMark,
  expandCodes,
  inkOn,
  logIntensity,
  maxStrength,
  orgShade,
  paintDensity,
  paintRoleMix,
  relativeLuminance,
  resetCodeWarnings,
  roleChip,
  roleColor,
  roleInk,
  roleLegendTooltip,
  rolePrecedence,
  roleRank,
  roleTooltip,
  sortRoles,
  strengthAlpha,
} from '../src/palette'

describe('role axis', () => {
  it('has ten roles and ten unique two-letter codes', () => {
    expect(ROLES.length).toBe(10)
    const codes = Object.values(ROLE_CODE)
    expect(new Set(codes).size).toBe(10)
    for (const c of codes) expect(c).toMatch(/^[a-z]{2}$/)
  })

  it('precedence is a permutation of the roles, introduced strongest', () => {
    expect(new Set(ROLE_PRECEDENCE)).toEqual(new Set(ROLES))
    expect(ROLE_PRECEDENCE[0]).toBe('introduced')
    expect(ROLE_PRECEDENCE[ROLE_PRECEDENCE.length - 1]).toBe('mentioned')
    expect(roleRank('introduced')).toBeLessThan(roleRank('analyzed_internals'))
    expect(roleRank('analyzed_internals')).toBeLessThan(roleRank('evaluated_behavioral'))
    expect(roleRank('modified')).toBeLessThan(roleRank('built_on'))
    expect(roleRank('built_on')).toBeLessThan(roleRank('instrument'))
    expect(roleRank('usage_experience')).toBeLessThan(roleRank('discussed'))
    expect(roleRank('cited_work')).toBeLessThan(roleRank('mentioned'))
  })

  it('codes round-trip', () => {
    for (const r of ROLES) expect(ROLE_BY_CODE[ROLE_CODE[r]]).toBe(r)
  })
})

describe('rolePrecedence', () => {
  it('picks the highest-precedence role regardless of strength', () => {
    // mentioned at 4 must not beat introduced at 1 — precedence is by role, strength only shades.
    expect(rolePrecedence({ mentioned: 4, introduced: 1 })).toBe('introduced')
    expect(rolePrecedence({ cited_work: 3, built_on: 1, discussed: 4 })).toBe('built_on')
  })

  it('ignores zero-valued and unknown keys, and returns null when nothing is left', () => {
    expect(rolePrecedence({})).toBeNull()
    expect(rolePrecedence({ mentioned: 0 })).toBeNull()
    expect(rolePrecedence({ not_a_role: 4 })).toBeNull()
    expect(rolePrecedence({ not_a_role: 4, discussed: 2 })).toBe('discussed')
  })
})

describe('sortRoles / maxStrength', () => {
  it('orders strongest-precedence first and drops zeros', () => {
    expect(sortRoles({ mentioned: 2, introduced: 1, built_on: 3 })).toEqual([
      'introduced',
      'built_on',
      'mentioned',
    ])
    expect(sortRoles({ mentioned: 0, built_on: 2 })).toEqual(['built_on'])
  })

  it('maxStrength reads the largest strength, not the strongest role', () => {
    expect(maxStrength({ introduced: 1, mentioned: 4 })).toBe(4)
    expect(maxStrength({})).toBe(0)
  })
})

describe('strength ramp', () => {
  it('is monotone over 0..4 and clamps outside it', () => {
    const ramp = [0, 1, 2, 3, 4].map(strengthAlpha)
    for (let i = 1; i < ramp.length; i++) expect(ramp[i]).toBeGreaterThan(ramp[i - 1])
    expect(strengthAlpha(4)).toBe(1)
    expect(strengthAlpha(-3)).toBe(strengthAlpha(0))
    expect(strengthAlpha(99)).toBe(strengthAlpha(4))
  })

  it('roleColor varies opacity with strength and hue with role', () => {
    expect(roleColor('built_on', 4)).not.toBe(roleColor('built_on', 1))
    expect(roleColor('built_on', 4)).not.toBe(roleColor('introduced', 4))
    expect(roleColor('introduced', 2)).toMatch(/^rgba\(\d+, \d+, \d+, [\d.]+\)$/)
  })
})

describe('expandCodes', () => {
  afterEach(() => {
    resetCodeWarnings()
    vi.restoreAllMocks()
  })

  it('turns the packed docs.json map into full role names', () => {
    expect(expandCodes({ bo: 3, ev: 4 })).toEqual({ built_on: 3, evaluated_behavioral: 4 })
  })

  it('drops codes it does not know rather than guessing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(expandCodes({ zz: 3, in: 1 })).toEqual({ introduced: 1 })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('zz')
  })

  it('reports an unknown code once, not once per row', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 5; i++) expandCodes({ qq: 2 })
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

// The wave-1 rule was "white ink at strength >= 3", which is backwards wherever the alpha ramp
// keeps the composite light: 44.7% of the 40 cells failed AA, the worst at 1.6:1. The ink is now
// derived from the composited fill, and this test recomputes the whole grid so that a future hue
// edit that reopens the problem is a failing test rather than an unreadable badge.
describe('chip contrast (WCAG AA)', () => {
  const cells = ROLES.flatMap((role) => [1, 2, 3, 4].map((s) => ({ role, strength: s })))

  it('every (role, strength) chip reaches 4.5:1 with the ink the palette picks', () => {
    const failures: string[] = []
    for (const { role, strength } of cells) {
      const bg = compositeOnWhite(ROLE_HUE[role], strengthAlpha(strength))
      const ratio = contrastRatio(roleInk(role, strength), bg)
      if (ratio < 4.5) failures.push(`${role}@${strength} = ${ratio.toFixed(2)}:1`)
    }
    expect(failures).toEqual([])
  })

  it('picks the better of the two inks, not a fixed strength threshold', () => {
    for (const { role, strength } of cells) {
      const bg = compositeOnWhite(ROLE_HUE[role], strengthAlpha(strength))
      const chosen = contrastRatio(roleInk(role, strength), bg)
      const other = contrastRatio(roleInk(role, strength) === INK_DARK ? INK_LIGHT : INK_DARK, bg)
      expect(chosen, `${role}@${strength}`).toBeGreaterThanOrEqual(other)
    }
  })

  it('is dark ink nearly everywhere — only the darkest fills flip', () => {
    const white = cells.filter(({ role, strength }) => roleInk(role, strength) === INK_LIGHT)
    // Documented outcome of the wave-1.5 hue pass, not an arbitrary number: analyzed_internals at
    // 3–4 and discussed at 4 are the only fills dark enough to need paper-coloured ink.
    expect(white.map((c) => `${c.role}@${c.strength}`).sort()).toEqual([
      'analyzed_internals@3',
      'analyzed_internals@4',
      'discussed@4',
    ])
  })

  it('luminance and ratio agree with the WCAG definitions on known values', () => {
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 6)
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 6)
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 6)
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 6)
  })

  it('compositeOnWhite interpolates towards paper', () => {
    expect(compositeOnWhite('#000000', 1)).toBe('#000000')
    expect(compositeOnWhite('#000000', 0)).toBe('#ffffff')
    expect(compositeOnWhite('#000000', 0.5)).toBe('#808080')
  })
})

// The chip is its own surface: light tinted fill, 1px border in the role hue, dark hue-toned ink.
// The AA guarantee is asserted on WHAT IS ACTUALLY RENDERED — `roleChip().ink` against
// `roleChip().fill` — and both come from the same function the component calls, so a ramp edit that
// makes chips unreadable fails here rather than on screen. `ROLE_CHIP_INK` is hard-coded precisely
// so this is a measurement of two independent constants and not an identity.
describe('microbadge chip', () => {
  const cells = ROLES.flatMap((role) => [1, 2, 3, 4].map((s) => ({ role, strength: s })))

  it('every (role, strength) chip reaches WCAG AA 4.5:1, ink against its own fill', () => {
    const failures: string[] = []
    for (const { role, strength } of cells) {
      const { fill, ink } = roleChip(role, strength)
      const ratio = contrastRatio(ink, fill)
      if (ratio < 4.5) failures.push(`${role}@${strength} = ${ratio.toFixed(2)}:1`)
    }
    expect(failures).toEqual([])
  })

  it('keeps a margin above the threshold rather than sitting on it', () => {
    const worst = Math.min(
      ...cells.map(({ role, strength }) => {
        const { fill, ink } = roleChip(role, strength)
        return contrastRatio(ink, fill)
      }),
    )
    // 5.11:1 at the ramp this was designed against (built_on@4, the lightest ink on the darkest
    // fill). A hue nudge that eats the margin should be visible in this number before it is a bug.
    expect(worst).toBeGreaterThan(5)
  })

  it('is a LIGHT surface at every strength — the chip never needs paper-coloured ink', () => {
    for (const { role, strength } of cells) {
      const { fill } = roleChip(role, strength)
      // Every fill is lighter than the mid-grey where the ink dead band lives, so dark ink always
      // wins; this is the property that lets the ink be one colour per role rather than per cell.
      expect(relativeLuminance(fill), `${role}@${strength}`).toBeGreaterThan(0.45)
      expect(inkOn(fill), `${role}@${strength}`).toBe(INK_DARK)
    }
  })

  it('is much lighter than the matrix-cell fill it replaced', () => {
    // The wave-3 complaint in one assertion: at full strength the chip used to be the saturated hue
    // itself. Cells and timeline dots still use that ramp — `roleColor` is untouched — but a chip
    // sitting inside a line of text does not.
    for (const role of ROLES) {
      const chip = relativeLuminance(roleChip(role, 4).fill)
      const cell = relativeLuminance(compositeOnWhite(ROLE_HUE[role], strengthAlpha(4)))
      expect(chip, role).toBeGreaterThan(cell)
    }
  })

  it('darkens fill and border together as strength rises, and clamps outside 0..4', () => {
    for (const role of ROLES) {
      const fills = [0, 1, 2, 3, 4].map((s) => relativeLuminance(roleChip(role, s).fill))
      const edges = [0, 1, 2, 3, 4].map((s) => relativeLuminance(roleChip(role, s).edge))
      for (let i = 1; i < fills.length; i++) {
        expect(fills[i], `${role} fill @${i}`).toBeLessThan(fills[i - 1])
        expect(edges[i], `${role} edge @${i}`).toBeLessThan(edges[i - 1])
      }
      // The border is always darker than the fill it encloses, so the chip has an edge even when
      // the fill is nearly paper.
      for (let s = 0; s <= 4; s++) {
        const { fill, edge } = roleChip(role, s)
        expect(relativeLuminance(edge), `${role}@${s}`).toBeLessThan(relativeLuminance(fill))
      }
      expect(roleChip(role, -2)).toEqual(roleChip(role, 0))
      expect(roleChip(role, 99)).toEqual(roleChip(role, 4))
      expect(roleChip(role, 4).edge).toBe(ROLE_HUE[role])
    }
  })
})

describe('display abbreviations and glosses', () => {
  it('are 4–6 readable characters, unique, and NOT the packed data codes', () => {
    const abbrs = ROLES.map((r) => ROLE_ABBR[r])
    expect(new Set(abbrs).size).toBe(10)
    for (const a of abbrs) expect(a).toMatch(/^[a-z]{4,6}$/)
    // The two alphabets must never converge: `ROLE_CODE` is what docs.json packs and export.py
    // writes, `ROLE_ABBR` is what a reader sees. A role whose abbr equalled its code would mean one
    // of the two moved.
    for (const r of ROLES) expect(ROLE_ABBR[r]).not.toBe(ROLE_CODE[r])
    // Three letters disambiguate every pair but introduced/analyzed_internals, which differ at four.
    const three = ROLES.map((r) => ROLE_ABBR[r].slice(0, 3))
    expect(three.filter((t) => t === 'int')).toHaveLength(2)
    expect(new Set(three).size).toBe(9)
  })

  it('gives every role a one-line gloss and every strength an anchor', () => {
    for (const r of ROLES) {
      expect(ROLE_GLOSS[r].length, r).toBeGreaterThan(40)
      expect(ROLE_GLOSS[r], r).not.toContain('\n')
    }
    expect(STRENGTH_LABEL).toHaveLength(5)
    expect(STRENGTH_GLOSS).toHaveLength(5)
  })

  it('quotes the public vocabulary without rubric section numbers', () => {
    for (const r of ROLES) {
      expect(ROLE_GLOSS[r], r).not.toMatch(/§|rubric-v|\(\d/)
    }
    expect(ROLE_GLOSS.built_on).toBe(
      'The model is a load-bearing component, weights unchanged, of a system the document contributes.',
    )
    expect(STRENGTH_GLOSS[4]).toBe('the document’s headline for that role; an honest abstract would name it')
  })

  it('explains each flag kind in the public vocabulary’s words', () => {
    for (const k of FLAG_KINDS) {
      expect(FLAG_GLOSS[k].length, k).toBeGreaterThan(30)
      expect(FLAG_LABEL[k], k).toBeTruthy()
    }
    expect(FLAG_GLOSS.matcher_fp).toContain('does not refer to the model at all')
  })

  it('builds a tooltip naming the role, its definition, and what the number means', () => {
    const tip = roleTooltip('analyzed_internals', 3)
    expect(tip).toContain('analyzed_internals')
    expect(tip).toContain(ROLE_GLOSS.analyzed_internals)
    expect(tip).toContain('Strength 3/4 (substantial)')
    // The public vocabulary's anchor for 3 ("Strength scale (0-4)" in the dataset's VOCABULARY.md).
    expect(tip).toContain('a main thread, a section’s worth')
    // Out-of-range strengths clamp rather than producing "Strength 7/4 (undefined)".
    expect(roleTooltip('mentioned', 9)).toContain('Strength 4/4 (central)')
    expect(roleTooltip('mentioned', -1)).toContain('Strength 0/4 (absent)')
    // The legend variant carries the definition without claiming a strength.
    expect(roleLegendTooltip('built_on')).toContain(ROLE_GLOSS.built_on)
    expect(roleLegendTooltip('built_on')).not.toMatch(/Strength \d\/4/)
  })
})

// The dark scheme (site-tokens.css). Every data colour comes in a light and a dark version, and the
// guarantees above are restated for the dark one on what is actually painted: the composite over the
// dark surface, against the ink the palette picks there.
describe('dark scheme', () => {
  const cells = ROLES.flatMap((role) => [1, 2, 3, 4].map((s) => ({ role, strength: s })))
  const hex = /^#[0-9a-f]{6}$/

  it('has ten distinct dark hues, the reference cluster three distinct steps of one family', () => {
    expect(new Set(Object.values(ROLE_HUE_DARK)).size).toBe(10)
    // At full strength a dark chip's border IS the hue, and the legend draws it: 3:1 on every page.
    for (const r of ROLES)
      for (const page of PAGES.dark)
        expect(contrastRatio(ROLE_HUE_DARK[r], page), `${r} on ${page}`).toBeGreaterThanOrEqual(AA_MARK)
    for (const r of ROLES) expect(roleHue(r, 'dark')).toBe(ROLE_HUE_DARK[r])
    for (const r of ROLES) expect(roleHue(r, 'light')).toBe(ROLE_HUE[r])
    // In light `discussed` is the darkest blue-grey; in dark it is the brightest.
    const L = (r: (typeof ROLES)[number], sc: 'light' | 'dark') => relativeLuminance(roleHue(r, sc))
    expect(L('discussed', 'light')).toBeLessThan(L('mentioned', 'light'))
    expect(L('discussed', 'dark')).toBeGreaterThan(L('cited_work', 'dark'))
    expect(L('cited_work', 'dark')).toBeGreaterThan(L('mentioned', 'dark'))
  })

  it('every (role, strength) cell reaches AA in both schemes, with the better ink', () => {
    const failures: string[] = []
    for (const scheme of SCHEMES)
      for (const { role, strength } of cells) {
        const { bg, ink } = roleCell(role, strength, scheme)
        expect(bg).toMatch(hex)
        const ratio = contrastRatio(ink, bg)
        if (ratio < AA_TEXT) failures.push(`${scheme} ${role}@${strength} = ${ratio.toFixed(2)}:1`)
        const other = ink === INKS[scheme].dark ? INKS[scheme].light : INKS[scheme].dark
        expect(ratio, `${scheme} ${role}@${strength}`).toBeGreaterThanOrEqual(contrastRatio(other, bg))
      }
    expect(failures).toEqual([])
  })

  it('cell fills move away from the paper as strength rises, in both schemes', () => {
    for (const scheme of SCHEMES)
      for (const role of ROLES) {
        const lum = [1, 2, 3, 4].map((s) => relativeLuminance(roleCell(role, s, scheme).bg))
        for (let i = 1; i < lum.length; i++) {
          if (scheme === 'light') expect(lum[i], `${role}@${i + 1}`).toBeLessThan(lum[i - 1])
          else expect(lum[i], `${role}@${i + 1}`).toBeGreaterThan(lum[i - 1])
        }
      }
  })

  it('every dark chip reaches AA with a margin, ink against its own fill', () => {
    const ratios = cells.map(({ role, strength }) => {
      const { fill, ink } = roleChip(role, strength).dark
      return { at: `${role}@${strength}`, r: contrastRatio(ink, fill) }
    })
    expect(ratios.filter((x) => x.r < AA_TEXT).map((x) => x.at)).toEqual([])
    // 5.20:1 at the ramp this was designed against (built_on@4).
    expect(Math.min(...ratios.map((x) => x.r))).toBeGreaterThan(5)
  })

  it('a dark chip is a DARK surface whose fill and border brighten with strength', () => {
    for (const role of ROLES) {
      const fills = [0, 1, 2, 3, 4].map((s) => relativeLuminance(roleChip(role, s).dark.fill))
      const edges = [0, 1, 2, 3, 4].map((s) => relativeLuminance(roleChip(role, s).dark.edge))
      for (let i = 1; i < fills.length; i++) {
        expect(fills[i], `${role} fill @${i}`).toBeGreaterThan(fills[i - 1])
        expect(edges[i], `${role} edge @${i}`).toBeGreaterThan(edges[i - 1])
      }
      for (let s = 0; s <= 4; s++) {
        const { fill, edge, ink } = roleChip(role, s).dark
        expect(relativeLuminance(fill), `${role}@${s}`).toBeLessThan(0.15)
        expect(relativeLuminance(edge), `${role}@${s}`).toBeGreaterThan(relativeLuminance(fill))
        expect(inkOn(fill, 'dark'), `${role}@${s}`).toBe(INKS.dark.light)
        expect(ink).toBe(ROLE_CHIP_INK_DARK[role])
      }
      expect(roleChip(role, 4).dark.edge).toBe(ROLE_HUE_DARK[role])
    }
  })

  it('every role mark reaches 3:1 against every page colour of its scheme', () => {
    const failures: string[] = []
    for (const scheme of SCHEMES)
      for (const role of ROLES) {
        const mark = roleMark(role, scheme)
        for (const page of PAGES[scheme]) {
          const r = contrastRatio(mark, page)
          if (r < AA_MARK) failures.push(`${scheme} ${role} on ${page} = ${r.toFixed(2)}:1`)
        }
      }
    expect(failures).toEqual([])
    // Light `mentioned` (#9aa5b1) is 2.4:1 on the page and must have been darkened; dark hues
    // already clear 3:1 and come back unchanged.
    expect(roleMark('mentioned', 'light')).not.toBe(ROLE_HUE.mentioned)
    expect(roleMark('built_on', 'dark')).toBe(ROLE_HUE_DARK.built_on)
  })

  it('the density and rate ramps reach AA at every step, in both schemes', () => {
    const failures: string[] = []
    for (const max of [1, 2, 10, 1000, 22480]) {
      const counts = Array.from({ length: Math.min(max, 2000) }, (_, i) => i + 1).concat([max])
      for (const n of counts) {
        const p = paintDensity(n, max)
        for (const [scheme, q] of [['light', p], ['dark', p.dark]] as const) {
          const r = contrastRatio(q.ink, q.bg)
          if (r < AA_TEXT) failures.push(`density ${n}/${max} ${scheme} = ${r.toFixed(2)}:1`)
        }
      }
    }
    expect(failures).toEqual([])
  })

  it('the density ramp stays monotone through the dead-band nudge', () => {
    const max = 22480
    const ns = [1, 2, 3, 5, 8, 13, 30, 100, 300, 1000, 5000, max]
    const light = ns.map((n) => relativeLuminance(paintDensity(n, max).bg))
    const dark = ns.map((n) => relativeLuminance(paintDensity(n, max).dark.bg))
    for (let i = 1; i < ns.length; i++) {
      expect(light[i], `light ${ns[i]}`).toBeLessThanOrEqual(light[i - 1])
      expect(dark[i], `dark ${ns[i]}`).toBeGreaterThanOrEqual(dark[i - 1])
    }
  })

  it('readableFill leaves a readable composite alone and lifts one in the dead band', () => {
    // #0f4356 at 0.64 over white sits in the light dead band (neither ink reaches 4.5:1).
    const raw = compositeOn(DENSITY_HUE.light, 0.64, PAPER.light)
    const best = Math.max(contrastRatio(INKS.light.dark, raw), contrastRatio(INKS.light.light, raw))
    expect(best).toBeLessThan(AA_TEXT)
    const fixed = readableFill(DENSITY_HUE.light, 0.64, 'light')
    expect(contrastRatio(fixed.ink, fixed.bg)).toBeGreaterThanOrEqual(AA_TEXT)
    expect(relativeLuminance(fixed.bg)).toBeLessThan(relativeLuminance(raw))
    const fine = readableFill(DENSITY_HUE.light, 0.12, 'light')
    expect(fine.bg).toBe(compositeOn(DENSITY_HUE.light, 0.12, PAPER.light))
  })

  it('the style helpers set both schemes, and nothing light-only', () => {
    const vars = [
      cellStyle(paintDensity(5, 100)),
      cellStyle(paintRoleMix({ built_on: 3 })),
      chipStyle(roleChip('introduced', 2)),
      markStyle('analyzed_internals', 1),
    ]
    for (const v of vars) {
      const keys = Object.keys(v)
      for (const k of keys.filter((k) => !k.endsWith('-d'))) expect(keys, k).toContain(`${k}-d`)
      for (const [k, val] of Object.entries(v)) expect(val, k).toMatch(/^(#[0-9a-f]{6}|rgba\(\d+, \d+, \d+, [\d.]+\)|transparent)$/)
    }
    expect(markStyle('built_on', 2)['--pf-d']).toBe(roleColor('built_on', 2, 'dark'))
    expect(markStyle('built_on', 2)['--pe']).toBe(roleMark('built_on', 'light'))
  })

  it('takes its paper, inks and ramp hues from the site tokens', () => {
    const tokens = readFileSync(join(__dirname, '../src/site-tokens.css'), 'utf8').toLowerCase()
    const site = [
      PAPER.dark,
      INKS.light.dark,
      INKS.dark.dark,
      DENSITY_HUE.light,
      DENSITY_HUE.dark,
      ...PAGES.light,
      ...PAGES.dark,
    ]
    for (const c of site) expect(tokens, c).toContain(c)
  })
})

describe('the "prototype" label (--faint)', () => {
  it('is fainter than --muted and still 4.5:1 on the explorer bar in both schemes', () => {
    const styles = readFileSync(join(__dirname, '../src/styles.css'), 'utf8')
    const tokens = readFileSync(join(__dirname, '../src/site-tokens.css'), 'utf8')
    const m = /--faint: color-mix\(in srgb, var\(--muted\) (\d+)%, var\(--surface\)\)/.exec(styles)
    expect(m, '--faint definition').not.toBeNull()
    const share = Number(m?.[1]) / 100
    expect(styles).toMatch(/\.prototype \{[^}]*color: var\(--faint\)/)
    const block = (start: string) => tokens.slice(tokens.indexOf(start))
    const value = (css: string, name: string) => {
      const v = new RegExp(`${name}:\\s*(#[0-9a-f]{6,8})`, 'i').exec(css)?.[1]
      if (!v) throw new Error(`no ${name}`)
      return v.toLowerCase()
    }
    for (const [scheme, css] of [
      ['light', block(':root {')],
      ['dark', block(':root[data-theme="dark"] {')],
    ] as const) {
      const muted = value(css, '--muted')
      const surface = value(css, '--surface')
      const bg = value(css, '--bg')
      const glass = value(css, '--surface-glass')
      // the bar: the glass colour at its alpha over the page background
      const bar = compositeOn(glass.slice(0, 7), parseInt(glass.slice(7, 9), 16) / 255, bg)
      const faint = compositeOn(muted, share, surface)
      const ratio = contrastRatio(faint, bar)
      expect(ratio, `${scheme} ${faint} on ${bar}`).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(faint, bg), `${scheme} on the page`).toBeGreaterThanOrEqual(4.5)
      expect(ratio, scheme).toBeLessThan(contrastRatio(muted, bar))
    }
  })
})

describe('neutral org band', () => {
  it('stays readable at every shade', () => {
    for (const n of [1, 3, 7, 12, 20]) {
      for (let i = 0; i < n; i++) {
        const shade = orgShade(i, n)
        expect(contrastRatio(inkOn(shade), shade), `${shade} (${i}/${n})`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('never collides with a role hue', () => {
    // Euclidean distance in sRGB — crude, but the point is only "visibly a different family", and
    // the reserved band is warm tan/brown while no role hue is.
    const dist = (a: string, b: string) => {
      const px = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16))
      const [x, y] = [px(a), px(b)]
      return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])
    }
    for (let i = 0; i < 12; i++) {
      const shade = orgShade(i, 12)
      for (const role of ROLES) {
        expect(dist(shade, ROLE_HUE[role]), `${shade} vs ${role}`).toBeGreaterThan(40)
      }
    }
  })

  it('stays readable at every shade in the dark scheme, its salient end a visible mark', () => {
    for (const n of [1, 2, 3, 7, 12, 20]) {
      for (let i = 0; i < n; i++) {
        const shade = orgShade(i, n, 'dark')
        expect(contrastRatio(inkOn(shade, 'dark'), shade), `${shade} (${i}/${n})`).toBeGreaterThanOrEqual(4.5)
      }
    }
    // The timeline draws its lifecycle markers in orgShade(1, 2): the most salient shade.
    for (const scheme of SCHEMES)
      for (const page of PAGES[scheme])
        expect(contrastRatio(orgShade(1, 2, scheme), page), `${scheme} ${page}`).toBeGreaterThanOrEqual(AA_MARK)
  })

  it('is deterministic and wraps rather than throwing', () => {
    expect(orgShade(3, 7)).toBe(orgShade(3, 7))
    expect(orgShade(7, 7)).toBe(orgShade(0, 7))
    expect(orgShade(-1, 7)).toBe(orgShade(6, 7))
    expect(orgShade(0, 0)).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('gives distinct shades to distinct indices', () => {
    const shades = Array.from({ length: 10 }, (_, i) => orgShade(i, 10))
    expect(new Set(shades).size).toBe(10)
  })
})

describe('logIntensity', () => {
  it('is 0 for nothing and 1 at the maximum', () => {
    expect(logIntensity(0, 100)).toBe(0)
    expect(logIntensity(100, 100)).toBe(1)
  })

  it('gives a single doc a visible floor', () => {
    // The whole reason for log shading: with 3,000 docs in the busiest cell, a linear ramp puts a
    // 1-doc cell at 0.03% and it disappears.
    expect(logIntensity(1, 3000)).toBeGreaterThanOrEqual(0.12)
  })

  it('is monotone and compresses the top of the range', () => {
    const ramp = [1, 2, 5, 20, 100, 1000].map((n) => logIntensity(n, 1000))
    for (let i = 1; i < ramp.length; i++) expect(ramp[i]).toBeGreaterThan(ramp[i - 1])
    // log, not linear: ten docs out of a thousand must be well above 1% of the ramp.
    expect(logIntensity(10, 1000)).toBeGreaterThan(0.3)
  })
})

describe('lenses', () => {
  it('paintDensity shades by volume and returns readable ink', () => {
    const empty = paintDensity(0, 50)
    expect(empty.bg).toBe('transparent')
    expect(empty.weight).toBe(0)
    const busy = paintDensity(50, 50)
    expect(busy.weight).toBe(1)
    expect(contrastRatio(busy.ink, busy.bg)).toBeGreaterThanOrEqual(4.5)
    expect(paintDensity(2, 50).weight).toBeLessThan(busy.weight)
  })

  it('paintRoleMix uses the highest-precedence role at its own strength', () => {
    const paint = paintRoleMix({ mentioned: 4, introduced: 2 })
    // Opaque per-scheme fills since the dark scheme: the light pair is the role's cell paint, which
    // is the hue at the strength's alpha over paper.
    expect(paint.bg).toBe(roleCell('introduced', 2, 'light').bg)
    expect(paint.bg).toBe(compositeOnWhite(ROLE_HUE.introduced, strengthAlpha(2)))
    expect(paint.ink).toBe(roleInk('introduced', 2))
    expect(paint.dark).toEqual(roleCell('introduced', 2, 'dark'))
    expect(paint.label).toContain('introduced')
    expect(paintRoleMix({}).bg).toBe('transparent')
    expect(paintRoleMix({}).dark.bg).toBe('transparent')
  })
})

// One place for borrowed values (site-tokens.css), one for data colours (palette.ts), one marked
// block for the explorer's own tokens (top of styles.css). Everything else must go through custom
// properties, or a scheme switch or a re-sync with the website silently misses it.
describe('colour and font authority', () => {
  const src = join(__dirname, '../src')
  const literal = /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|:\s*(?:white|black)\b/i

  it('no stylesheet but site-tokens.css holds a colour literal outside the explorer-only block', () => {
    const offenders: string[] = []
    for (const f of readdirSync(src).filter((f) => f.endsWith('.css') && f !== 'site-tokens.css')) {
      let css = readFileSync(join(src, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, (c) =>
        c.includes('EXPLORER-ONLY TOKENS') ? '/*EXPLORER-ONLY*/' : '',
      )
      if (f === 'styles.css') {
        const a = css.indexOf('/*EXPLORER-ONLY*/')
        const b = css.indexOf('.paint, .paint-mark')
        expect(a, 'explorer-only block marker').toBeGreaterThanOrEqual(0)
        expect(b).toBeGreaterThan(a)
        css = css.slice(0, a) + css.slice(b)
      }
      css.split('\n').forEach((line, i) => {
        if (literal.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
        if (/font-family\s*:(?![^;]*var\(--font-)(?![^;]*inherit)/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
      })
    }
    expect(offenders).toEqual([])
  })

  it('no component writes a colour literal; palette.ts is the only module that does', () => {
    const offenders: string[] = []
    for (const f of readdirSync(src).filter((f) => /\.tsx?$/.test(f) && f !== 'palette.ts')) {
      readFileSync(join(src, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/#[0-9a-f]{6}\b|\brgba?\(/i.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
        })
    }
    expect(offenders).toEqual([])
  })
})

