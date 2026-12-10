// The single colour/role source for the whole app. Everything that draws a role —
// microbadges, the doc-page roles table, the matrix cells and the timeline — imports from here. Pure
// data → colour functions, no React, no DOM: each matrix lens (density, role mix) is one function of
// the same shape.

export const ROLES = [
  'mentioned',
  'cited_work',
  'discussed',
  'usage_experience',
  'built_on',
  'instrument',
  'modified',
  'evaluated_behavioral',
  'analyzed_internals',
  'introduced',
] as const
// The rubric's own axis order; the export packs role strengths in this order (contracts.ts).

export type Role = (typeof ROLES)[number]

export const ROLE_SET: ReadonlySet<string> = new Set<string>(ROLES)

export function isRole(s: string): s is Role {
  return ROLE_SET.has(s)
}

export type Cluster = 'reference' | 'use' | 'study' | 'origin'

/** Two-letter chip codes (`in`, `ev`, `bo`, …). Unique across the ten roles. */
export const ROLE_CODE: Record<Role, string> = {
  mentioned: 'mn',
  cited_work: 'cw',
  discussed: 'ds',
  usage_experience: 'ux',
  built_on: 'bo',
  instrument: 'it',
  modified: 'md',
  evaluated_behavioral: 'ev',
  analyzed_internals: 'ai',
  introduced: 'in',
}

/** DISPLAY abbreviations, 4–6 characters. Not a data format: `ROLE_CODE` above is the key of the
 *  in-memory role maps (`DocRow.r`, `DocRow.v`), and the two must never be conflated. These exist because two
 *  letters (`ux`, `it`, `ai`) are unreadable without a key, and a chip that needs a key is a chip
 *  nobody reads. Chosen so the first three letters alone disambiguate every pair except
 *  `intrnl`/`intro`, which differ at character four. */
export const ROLE_ABBR: Record<Role, string> = {
  mentioned: 'ment',
  cited_work: 'cite',
  discussed: 'disc',
  usage_experience: 'usage',
  built_on: 'built',
  instrument: 'instr',
  modified: 'modif',
  evaluated_behavioral: 'eval',
  analyzed_internals: 'intrnl',
  introduced: 'intro',
}

/** One line per role: the definitions of the release's public vocabulary (VOCABULARY.md in the
 *  dataset, "Roles of `model_roles`"), with the rubric section numbers left out. Quoted rather than
 *  paraphrased: a tooltip that invents a definition is worse than no tooltip, because the reader
 *  cannot tell it apart from the one the annotation was graded against. */
export const ROLE_GLOSS: Record<Role, string> = {
  mentioned:
    'The model is genuinely named; the umbrella presence role, at least the maximum of the other nine, and at least 2 when the model is named in several places even if each is brief.',
  cited_work: 'The document relays or builds on other work’s claims or results about the model.',
  discussed:
    'The document argues, critiques, forecasts or reports about the model in its own voice from public information, without new experiments; speculative or unreleased models can only be mentioned, cited_work or discussed.',
  usage_experience:
    'First-person report of practically using the model without a systematic protocol; advice to others is discussed.',
  built_on:
    'The model is a load-bearing component, weights unchanged, of a system the document contributes.',
  instrument:
    'The model is apparatus for results about something else: judge, data generator, attacker, monitor, simulated user, distillation teacher.',
  modified:
    'The document’s own work changes the model’s weights or training: fine-tuning, unlearning, editing, quantization, distillation student.',
  evaluated_behavioral:
    'The document runs the model and measures it through inputs and outputs with a defined protocol; a baseline row is 1-2, the focal target 3-4.',
  analyzed_internals:
    'The document works with the model’s internals: probing, sparse autoencoders, steering, circuits, weight inspection.',
  introduced:
    'The document is the developer’s own introduction or official documentation of the model (release paper, technical report, model or system card), or releases a derivative; third-party reports never are.',
}

/** The strength scale, 0–4, as the public vocabulary states it ("Strength scale (0-4)"). Strength is
 *  the PROMINENCE OF THIS ROLE IN THIS DOCUMENT — not the model's importance in the field and not the
 *  grader's confidence, which is the misreading the tooltip exists to prevent. */
export const STRENGTH_LABEL = ['absent', 'trace', 'minor but real', 'substantial', 'central'] as const

export const STRENGTH_GLOSS: readonly string[] = [
  'the role is not exhibited',
  'one brief occurrence (one sentence, one table row, a footnote); deleting it would not change the document',
  'a paragraph’s worth, or a secondary component or experiment',
  'a main thread, a section’s worth; removing it changes the document materially',
  'the document’s headline for that role; an honest abstract would name it',
]

/** The four documented kinds of `model_roles` flags (`kind:node[:by]`), each explaining why the
 *  annotation gave a name-matcher candidate every role 0, in the public vocabulary's words
 *  ("annotations.model_roles.payload.flags"). `other` is the export's bucket for the few flag strings
 *  that start with none of the four. */
export const FLAG_GLOSS = {
  subsumed:
    'The family or group entry appears only as shorthand for a specific model, which carries the roles.',
  bib_only:
    'The entry appears only in the references or fails the rubric’s bibliography deletion test.',
  matcher_fp:
    'The matched text does not refer to the model at all (a person, an unrelated product, another word).',
  not_found:
    'The grader could not locate the matched text or any real presence of the model (absence of evidence, not a claim about the bibliography).',
  other: 'A flag of none of the four documented kinds, kept as the release ships it.',
} as const

/** Display names of the flag kinds, for table rows and chips. */
export const FLAG_LABEL = {
  subsumed: 'subsumed',
  bib_only: 'bibliography only',
  matcher_fp: 'matcher false positive',
  not_found: 'not found',
  other: 'other',
} as const

/** The full tooltip for one graded (role, strength) chip: name, definition, and what the number on
 *  the 0–4 scale means. Every surface that draws a chip passes this to `title`. */
export function roleTooltip(role: Role, strength: number): string {
  const s = Math.max(0, Math.min(4, Math.round(strength)))
  return `${role} — ${ROLE_GLOSS[role]}\nStrength ${s}/4 (${STRENGTH_LABEL[s]}): ${STRENGTH_GLOSS[s]}.`
}

/** The tooltip for a role with no strength attached — a legend swatch, or a quote's role list. */
export function roleLegendTooltip(role: Role): string {
  return `${role} — ${ROLE_GLOSS[role]}\nStrength is 0–4: prominence of this role in the document.`
}

/** code → role, for reading the decoded `r` and `v` maps of the document rows. */
export const ROLE_BY_CODE: Record<string, Role> = Object.fromEntries(
  ROLES.map((r) => [ROLE_CODE[r], r]),
) as Record<string, Role>

export const ROLE_CLUSTER: Record<Role, Cluster> = {
  mentioned: 'reference',
  cited_work: 'reference',
  discussed: 'reference',
  usage_experience: 'use',
  built_on: 'use',
  instrument: 'use',
  modified: 'use',
  evaluated_behavioral: 'study',
  analyzed_internals: 'study',
  introduced: 'origin',
}

export const CLUSTER_LABEL: Record<Cluster, string> = {
  reference: 'reference',
  use: 'use',
  study: 'study',
  origin: 'origin',
}

/** Hue families per cluster: reference muted blue-gray, use green/teal, study
 *  orange/purple, origin gold. Roles within a cluster get distinct shades of the family so a
 *  badge is readable on its own, not only relative to its neighbours.
 *
 *  Five of the ten were nudged in lightness earlier (cited_work, discussed, built_on, modified
 *  lighter; analyzed_internals darker) because at some strength their chip landed in the band where
 *  NEITHER dark nor white ink reaches WCAG AA 4.5:1 — see the dead-band note on `inkOn`. The nudge
 *  is the minimum lightness change that clears the band with margin; hue and saturation are
 *  untouched, so the cluster families read the same. `tests/palette.test.ts` recomputes the
 *  contrast of all 40 (role, strength) cells, so a future hue edit that reopens the problem is red
 *  rather than merely ugly. */
export const ROLE_HUE: Record<Role, string> = {
  mentioned: '#9aa5b1',
  cited_work: '#8391a1',
  discussed: '#637488',
  usage_experience: '#45a29e',
  instrument: '#2f9e8f',
  built_on: '#20a46b',
  modified: '#48a336',
  evaluated_behavioral: '#d97706',
  analyzed_internals: '#6e3898',
  introduced: '#c08a1e',
}

/** The same ten hues for the DARK scheme. On a dark page salience runs the other way (brighter =
 *  louder), so each light hue's HSL lightness is mirrored, `clamp(1.15 − l, 0.55, 0.70)`, with hue
 *  kept and saturation floored at 0.25; the three blue-greys of the reference cluster stay three
 *  distinct steps of one family, `discussed` the brightest as it is the darkest in light. Hard-coded
 *  like `ROLE_CHIP_INK`, so the dark-scheme tests in `tests/palette.test.ts` measure real pairs;
 *  re-derive with the same recipe when a light hue changes. */
export const ROLE_HUE_DARK: Record<Role, string> = {
  mentioned: '#708ba9',
  cited_work: '#7891ae',
  discussed: '#9caec4',
  usage_experience: '#93d1ce',
  instrument: '#89dcd1',
  built_on: '#7fe6ba',
  modified: '#99d98c',
  evaluated_behavioral: '#fbb86a',
  analyzed_internals: '#b78fd6',
  introduced: '#eac57b',
}

/** Precedence, strongest first. Index in this array IS the rank. */
export const ROLE_PRECEDENCE: readonly Role[] = [
  'introduced',
  'analyzed_internals',
  'evaluated_behavioral',
  'modified',
  'built_on',
  'instrument',
  'usage_experience',
  'discussed',
  'cited_work',
  'mentioned',
] as const

const RANK: Record<Role, number> = Object.fromEntries(
  ROLE_PRECEDENCE.map((r, i) => [r, i]),
) as Record<Role, number>

/** Rank of a role; 0 = highest precedence (`introduced`). */
export function roleRank(role: Role): number {
  return RANK[role]
}

/** Strength 0–4 → opacity. Strength 0 should not normally be rendered (the rubric omits zero-valued
 *  roles), but it is given a visible floor rather than 0 so a bug shows up as a pale chip instead of
 *  an invisible one. */
const STRENGTH_ALPHA = [0.2, 0.38, 0.58, 0.79, 1.0] as const

export function strengthAlpha(strength: number): number {
  const i = Math.max(0, Math.min(4, Math.round(strength)))
  return STRENGTH_ALPHA[i]
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ]
}

/** The colour for one (role, strength) mark — hue from the role, opacity from the strength ramp.
 *  Translucent on purpose: the timeline dots overlap, and the overlap is the density reading. */
export function roleColor(role: Role, strength: number, scheme: Scheme = 'light'): string {
  const [r, g, b] = hexToRgb(roleHue(role, scheme))
  return `rgba(${r}, ${g}, ${b}, ${strengthAlpha(strength)})`
}

/** The role's hue in one colour scheme. */
export function roleHue(role: Role, scheme: Scheme): string {
  return scheme === 'dark' ? ROLE_HUE_DARK[role] : ROLE_HUE[role]
}

// --- colour schemes ---------------------------------------------------------------------------------
// The page has a light and a dark scheme (site-tokens.css). Every colour this module hands out comes
// in both, and the components never pick one: they spread `cellStyle`/`chipStyle`/`markStyle` into an
// element's `style`, which sets custom properties for both schemes (`--pf`, `--pi`, `--pe` and the
// same with `-d`), and the `.paint` rule in styles.css chooses the pair of the scheme in force. So an
// inline style never bakes in a light-only colour, and a scheme switch needs no re-render.

export type Scheme = 'light' | 'dark'
export const SCHEMES: readonly Scheme[] = ['light', 'dark']

/** The surfaces data colours are composited on and measured against, per scheme. Light composites on
 *  white (the conservative backdrop for light ink; the site's `--surface` #fcfbf8 differs by under 2%
 *  luminance). Dark composites on the site's dark `--surface`. `PAGES` are every page colour a mark
 *  can sit on (site `--bg`, `--surface`, `--surface-2`), for the 3:1 non-text check. */
export const PAPER: Record<Scheme, string> = { light: '#ffffff', dark: '#131e24' }
export const PAGES: Record<Scheme, readonly string[]> = {
  light: ['#f6f4ef', '#fcfbf8', '#ebe7de', '#ffffff'],
  dark: ['#0c1317', '#131e24', '#1a2932', '#0f181d'],
}

// --- contrast -------------------------------------------------------------------------------------
// Chips are drawn as a translucent hue over the page, so their EFFECTIVE colour is the composite,
// and the ink has to be chosen from that composite rather than from the strength. An earlier version
// flipped to white ink at strength >= 3, which is backwards where alpha keeps the composite light;
// measured on its hues, 44.7% of the 40 (role, strength) cells failed WCAG AA 4.5:1, worst at 1.6:1.

/** The two inks the app draws on coloured fills in the light scheme — the site's body ink and
 *  paper. Nothing else is used, so a cell that fails with both is a palette bug, not a styling
 *  choice. */
export const INK_DARK = '#1f292e'
export const INK_LIGHT = '#ffffff'

/** The ink pair per scheme. Dark scheme: the site's dark page colour and white; with these two the
 *  dead band (below) shrinks to a sliver around luminance 0.19. */
export const INKS: Record<Scheme, { dark: string; light: string }> = {
  light: { dark: INK_DARK, light: INK_LIGHT },
  dark: { dark: '#0c1317', light: '#ffffff' },
}

/** WCAG AA for normal text, and for non-text marks (WCAG 1.4.11). */
export const AA_TEXT = 4.5
export const AA_MARK = 3

/** WCAG relative luminance of an `#rrggbb` colour. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** WCAG contrast ratio between two `#rrggbb` colours, 1..21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

function toHex(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
}

/** `hex` at `alpha` composited over white — what the eye actually sees behind the label.
 *
 *  White, not the page background (#fbfbf9): the two differ by under 2% luminance, and white is the
 *  conservative choice for the light ink (the lighter the backdrop, the worse white ink does). */
export function compositeOnWhite(hex: string, alpha: number): string {
  return compositeOn(hex, alpha, '#ffffff')
}

/** `hex` at `alpha` composited over an opaque `backdrop`. */
export function compositeOn(hex: string, alpha: number, backdrop: string): string {
  const a = Math.max(0, Math.min(1, alpha))
  const [r, g, b] = hexToRgb(hex)
  const [br, bg, bb] = hexToRgb(backdrop)
  return `#${toHex(a * r + (1 - a) * br)}${toHex(a * g + (1 - a) * bg)}${toHex(a * b + (1 - a) * bb)}`
}

/** Whichever of the scheme's two inks reads better on an OPAQUE background colour.
 *
 *  There is a dead band in the middle — roughly luminance 0.18–0.27 in light, 0.18–0.20 in dark —
 *  where neither ink reaches 4.5:1. This function still returns the better of the two there (a
 *  4.0:1 label beats a 2.0:1 one), so the guarantee has to come from the fills: the role hues are
 *  chosen so no (role, strength) composite lands in the band, `orgShade` skips it outright, and the
 *  continuous ramps go through `readableFill`. */
export function inkOn(background: string, scheme: Scheme = 'light'): string {
  const { dark, light } = INKS[scheme]
  return contrastRatio(dark, background) >= contrastRatio(light, background) ? dark : light
}

/** One opaque fill with the ink that reads on it. */
export interface Paint {
  bg: string
  ink: string
}

/** `hue` at `alpha` over the scheme's paper, with the better ink — and, when that composite lands in
 *  the dead band, the alpha raised in steps of 0.01 until one ink reaches AA. Raising (never lowering)
 *  keeps a ramp monotone: a nudged step can only move towards the next one, not past the end. */
export function readableFill(hue: string, alpha: number, scheme: Scheme): Paint {
  let a = Math.max(0, Math.min(1, alpha))
  for (;;) {
    const bg = compositeOn(hue, a, PAPER[scheme])
    const ink = inkOn(bg, scheme)
    if (contrastRatio(ink, bg) >= AA_TEXT || a >= 1) return { bg, ink }
    a = Math.min(1, a + 0.01)
  }
}

/** An opaque (role, strength) fill with its ink, for surfaces where the fill IS the datum and carries
 *  a label (matrix cells in the role-mix lens, the model page's role bars). */
export function roleCell(role: Role, strength: number, scheme: Scheme = 'light'): Paint {
  return readableFill(roleHue(role, scheme), strengthAlpha(strength), scheme)
}

/** Readable ink on a role cell in the light scheme — computed from the composited fill, not from the
 *  strength. Comes out dark for 37 of the 40 cells; `analyzed_internals` at 3–4 and `discussed` at 4
 *  are the dark fills that take white. */
export function roleInk(role: Role, strength: number): string {
  return roleCell(role, strength, 'light').ink
}

/** A role's colour for a non-text mark (a timeline dot's ring, a legend swatch) in one scheme: the
 *  scheme's hue, darkened (light) or lightened (dark) in HSL lightness steps of 0.01 until it reaches
 *  3:1 against every page colour of that scheme (WCAG 1.4.11). Derived rather than hard-coded; the
 *  palette test measures the result against every page colour. */
export function roleMark(role: Role, scheme: Scheme): string {
  const hue = roleHue(role, scheme)
  const [h, s, l0] = hexToHsl(hue)
  const step = scheme === 'dark' ? 0.01 : -0.01
  for (let l = l0; l >= 0 && l <= 1; l += step) {
    const c = hslToHex(h, s, l)
    if (PAGES[scheme].every((p) => contrastRatio(c, p) >= AA_MARK)) return c
  }
  return scheme === 'dark' ? '#ffffff' : '#000000'
}

function hexToHsl(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255) as [number, number, number]
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h * 60, s, l]
}

// --- the microbadge chip -----------------------------------------------------------------------
// A chip is a different surface from a matrix cell, and painting them the same way was what
// went wrong in an earlier version: at strength 3–4 a saturated fill behind 4–6 characters of label
// is a loud block in the middle of a text row, and ten of them in a doc list read as a colour bar
// rather than as words.
//
// The chip therefore inverts the emphasis: a LIGHT tinted fill, a thin border in the role hue, and
// the label in a dark ink of the same hue. Strength moves the fill tint and the border darkness
// together, so a strength-1 chip is a whisper and a strength-4 chip is firm, without either of them
// ever needing paper-coloured ink. Matrix cells and timeline dots keep `roleColor`/`roleInk` —
// there the fill IS the datum and saturation is the right encoding.

/** Strength 0–4 → alpha of the role hue in the chip's FILL. Deliberately far below `STRENGTH_ALPHA`:
 *  everything here composites to a near-paper tint. */
const CHIP_FILL_ALPHA = [0.06, 0.12, 0.19, 0.28, 0.38] as const
/** Strength 0–4 → alpha of the role hue in the chip's 1px BORDER. Higher than the fill at every
 *  step, so the chip always has a visible edge even when its fill is nearly paper. */
const CHIP_EDGE_ALPHA = [0.45, 0.6, 0.75, 0.88, 1.0] as const

const clampStrength = (strength: number): number => Math.max(0, Math.min(4, Math.round(strength)))

/** The chip label ink per role: the role hue taken to HSL lightness 0.22 with saturation floored at
 *  0.35 (the three blue-grays of the reference cluster are too desaturated to survive darkening
 *  otherwise, and land on the same ink — they are one family and read as one).
 *
 *  Hard-coded rather than derived so that `tests/palette.test.ts` measures a real pair: a future
 *  edit to `ROLE_HUE` or to `CHIP_FILL_ALPHA` moves the fill without moving the ink, and the AA
 *  assertion over all 40 (role, strength) chips goes red instead of the chip going grey-on-grey.
 *  Re-derive with the same recipe when a hue changes. */
export const ROLE_CHIP_INK: Record<Role, string> = {
  mentioned: '#24374c',
  cited_work: '#24374c',
  discussed: '#24374c',
  usage_experience: '#224f4d',
  instrument: '#1a564e',
  built_on: '#125e3d',
  modified: '#25541c',
  evaluated_behavioral: '#6d3c03',
  analyzed_internals: '#3b1e52',
  introduced: '#61460f',
}

/** The chip label ink per role in the DARK scheme: the dark hue taken to HSL lightness 0.88 with
 *  saturation floored at 0.35, the reference cluster again sharing one ink. Hard-coded for the same
 *  reason as `ROLE_CHIP_INK`. */
export const ROLE_CHIP_INK_DARK: Record<Role, string> = {
  mentioned: '#d6e0eb',
  cited_work: '#d6e0eb',
  discussed: '#d6e0eb',
  usage_experience: '#d4edec',
  instrument: '#d0f1ec',
  built_on: '#ccf5e3',
  modified: '#d6f0d1',
  evaluated_behavioral: '#fde2c3',
  analyzed_internals: '#e2d2ef',
  introduced: '#f7e8ca',
}

/** Everything one microbadge needs to paint itself in one scheme. Opaque hexes, not `rgba()`: a chip
 *  sits on the page, on a card, and inside a hovered row, and a translucent fill would read as three
 *  different strengths in those three places. */
export interface ChipSwatch {
  fill: string
  edge: string
  ink: string
}

/** The light-scheme swatch at the top level (what the tests have always measured) and the dark one
 *  under `dark`. In the dark scheme the chip is a DARK tint whose fill and border get brighter with
 *  strength, and the ink is a pale tone of the hue. */
export interface ChipPaint extends ChipSwatch {
  dark: ChipSwatch
}

export function roleChip(role: Role, strength: number): ChipPaint {
  const s = clampStrength(strength)
  return {
    fill: compositeOnWhite(ROLE_HUE[role], CHIP_FILL_ALPHA[s]),
    edge: compositeOnWhite(ROLE_HUE[role], CHIP_EDGE_ALPHA[s]),
    ink: ROLE_CHIP_INK[role],
    dark: {
      fill: compositeOn(ROLE_HUE_DARK[role], CHIP_FILL_ALPHA[s], PAPER.dark),
      edge: compositeOn(ROLE_HUE_DARK[role], CHIP_EDGE_ALPHA[s], PAPER.dark),
      ink: ROLE_CHIP_INK_DARK[role],
    },
  }
}

// --- painting through custom properties ---------------------------------------------------------------
// What a component spreads into `style`. The `.paint` class (styles.css) turns these into
// `background-color`, `color`, `border-color` and SVG `fill` for the scheme in force: `--pf` fill,
// `--pi` ink, `--pe` edge (falls back to the fill), each with a `-d` twin for the dark scheme.

/** Inline custom properties; the caller casts to React's `CSSProperties`. */
export type PaintVars = Record<`--${string}`, string>

/** A matrix cell or a role-bar segment. */
export function cellStyle(p: CellPaint): PaintVars {
  return { '--pf': p.bg, '--pi': p.ink, '--pf-d': p.dark.bg, '--pi-d': p.dark.ink }
}

/** A (role, strength) fill with its ink, both schemes (the model page's role-bar segments). */
export function roleCellStyle(role: Role, strength: number): PaintVars {
  const light = roleCell(role, strength, 'light')
  const dark = roleCell(role, strength, 'dark')
  return { '--pf': light.bg, '--pi': light.ink, '--pf-d': dark.bg, '--pi-d': dark.ink }
}

/** A role chip. */
export function chipStyle(p: ChipPaint): PaintVars {
  return {
    '--pf': p.fill,
    '--pe': p.edge,
    '--pi': p.ink,
    '--pf-d': p.dark.fill,
    '--pe-d': p.dark.edge,
    '--pi-d': p.dark.ink,
  }
}

/** A timeline dot: translucent role fill (strength), and a ring in the role's mark colour so every dot
 *  reaches 3:1 against the page whatever its strength. */
export function markStyle(role: Role, strength: number): PaintVars {
  return {
    '--pf': roleColor(role, strength, 'light'),
    '--pe': roleMark(role, 'light'),
    '--pf-d': roleColor(role, strength, 'dark'),
    '--pe-d': roleMark(role, 'dark'),
  }
}

/** One flat colour in both schemes (a legend tick, a marker line): fill and edge alike. */
export function flatStyle(light: string, dark: string): PaintVars {
  return { '--pf': light, '--pe': light, '--pf-d': dark, '--pe-d': dark }
}

// --- neutral band for orgs and models ---------------------------------------------------------------
// Orgs and models get shades within a reserved neutral band so they never collide with role
// hues. Warm tan/brown, because the reference cluster already owns the gray-blues. Chosen so an
// org chip can never be mistaken for a role chip at a glance and never has to compete with one for
// meaning.

const ORG_HUE_DEG = 28
const ORG_SAT = 0.3
// Lightness runs light→dark but SKIPS 0.45–0.53, where a tan of this saturation is exactly in the
// ink dead band (best available contrast 3.9:1). Two segments instead of one ramp: the jump is
// visible, which is if anything a help in telling adjacent shades apart. The dark scheme runs
// dark→light (salience is brightness there) and skips its own, narrower band around 0.46.
const ORG_SEGMENTS: Record<Scheme, readonly [number, number][]> = {
  light: [
    [0.78, 0.56],
    [0.44, 0.28],
  ],
  dark: [
    [0.26, 0.43],
    [0.5, 0.8],
  ],
}

function hslToHex(hDeg: number, s: number, l: number): string {
  const h = ((hDeg % 360) + 360) % 360
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  const seg = Math.floor(h / 60) % 6
  const rgb: [number, number, number] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ][seg] as [number, number, number]
  return `#${rgb.map((v) => toHex((v + m) * 255)).join('')}`
}

/** Shade `i` of `n` in the reserved neutral band — the colour for one org (or one model, on a view
 *  that needs to tell models apart without implying a role). Deterministic in (i, n, scheme), so a
 *  caller that renders the same list twice gets the same colours; index `n − 1` is the most salient
 *  shade in either scheme (darkest in light, brightest in dark). */
export function orgShade(i: number, n: number, scheme: Scheme = 'light'): string {
  const segments = ORG_SEGMENTS[scheme]
  const count = Math.max(1, n)
  const k = ((Math.round(i) % count) + count) % count
  // Distribute across both readable segments, proportionally to their length.
  const spans = segments.map(([a, b]) => Math.abs(a - b))
  const total = spans.reduce((s, v) => s + v, 0)
  const t = count === 1 ? 0 : (k / (count - 1)) * total
  let acc = 0
  for (let s = 0; s < segments.length; s++) {
    const [from, to] = segments[s]
    const span = spans[s]
    if (t <= acc + span || s === segments.length - 1) {
      const local = span === 0 ? 0 : Math.min(1, (t - acc) / span)
      return hslToHex(ORG_HUE_DEG, ORG_SAT, from + (to - from) * local)
    }
    acc += span
  }
  return hslToHex(ORG_HUE_DEG, ORG_SAT, segments[0][0])
}

// --- volume shading and lenses ------------------------------------------------------------------------

/** Doc counts across a matrix are extremely skewed (a handful of cells hold thousands, most hold
 *  one), so a linear ramp shows one black cell and 200 white ones. Log-scaled 0..1, with a visible
 *  floor: a cell with a single doc must not be indistinguishable from an empty one. */
export function logIntensity(count: number, max: number): number {
  if (count <= 0) return 0
  if (max <= 1) return 1
  const t = Math.log1p(count) / Math.log1p(max)
  return Math.max(0.12, Math.min(1, t))
}

/** Everything a lens says about one cell. Kept deliberately small — a lens decides colour, not
 *  layout: the matrix owns the geometry and the drawer. */
export interface CellPaint {
  /** light-scheme background (`transparent` for an empty cell) */
  bg: string
  /** readable ink for the cell's label on `bg` */
  ink: string
  /** the same pair for the dark scheme */
  dark: Paint
  /** 0..1 — how loud the cell is; for legends, sorting, and border weight, not for painting */
  weight: number
  /** short human description, for the title attribute */
  label: string
}

/** A lens maps whatever the aggregation produced for one cell to its colour signature. The matrix
 *  swaps lenses without touching the aggregation; `rollup.aggregateCells` produces the `Cell`. */
export type Lens<Cell> = (cell: Cell) => CellPaint

export const EMPTY_PAINT: CellPaint = {
  bg: 'transparent',
  ink: INKS.light.dark,
  dark: { bg: 'transparent', ink: INKS.dark.light },
  weight: 0,
  label: 'no docs',
}

/** The volume ramp's hue per scheme: the site's heading teal in light (`--heading`), its link cyan in
 *  dark (`--link`), so a density view reads as the site's own colour and is never misread as a role
 *  view. */
export const DENSITY_HUE: Record<Scheme, string> = { light: '#0f4356', dark: '#5fd4e6' }

function bothSchemes(hue: Record<Scheme, string>, w: number): { light: Paint; dark: Paint } {
  return { light: readableFill(hue.light, w, 'light'), dark: readableFill(hue.dark, w, 'dark') }
}

/** Volume lens — one hue, log-scaled alpha. */
export function paintDensity(count: number, max: number): CellPaint {
  if (count <= 0) return EMPTY_PAINT
  const w = logIntensity(count, max)
  const { light, dark } = bothSchemes(DENSITY_HUE, w)
  return { ...light, dark, weight: w, label: `${count} docs` }
}

/** Role-mix lens — the highest-precedence role present, shaded by its strength. */
export function paintRoleMix(roles: RolesMap): CellPaint {
  const role = rolePrecedence(roles)
  if (!role) return EMPTY_PAINT
  const strength = roles[role] ?? 1
  return {
    ...roleCell(role, strength, 'light'),
    dark: roleCell(role, strength, 'dark'),
    weight: strengthAlpha(strength),
    label: `${role} ${strength}/4`,
  }
}

export type RolesMap = Readonly<Record<string, number>>

/** Codes already reported by `expandCodes`, so a drifted export warns once rather than once per
 *  cell per render. Module-level and never cleared — the set of codes is bounded by the rubric. */
const warnedCodes = new Set<string>()
const frozenExpandedCache = new WeakMap<object, RolesMap>()

/** The document rows key roles by two-letter code (contracts.ts decodes the packed chunks into
 *  `{code: strength}` maps); every consumer works in full role names. Unknown codes are dropped
 *  rather than guessed at — but reported: an unknown code means export.py's role axis moved and
 *  this app's did not, and a verification tool is the last place that should swallow schema drift. */
export function expandCodes(packed: Readonly<Record<string, number>>): RolesMap {
  const hit = frozenExpandedCache.get(packed)
  if (hit) return hit
  const out: Record<string, number> = {}
  let hadUnknown = false
  for (const code in packed) {
    const role = ROLE_BY_CODE[code]
    if (role) out[role] = packed[code]
    else {
      hadUnknown = true
      if (!warnedCodes.has(code)) {
        warnedCodes.add(code)
        console.warn(`palette: the document rows carry role code "${code}", which this build does not know`)
      }
    }
  }
  if (!hadUnknown && Object.isFrozen(packed)) {
    Object.freeze(out)
    frozenExpandedCache.set(packed, out)
  }
  return out
}

/** Test seam: forget which unknown codes have been reported. */
export function resetCodeWarnings(): void {
  warnedCodes.clear()
}

/** The highest-precedence role present in a `{role: strength}` map, or null if the map is empty.
 *  Precedence is by role rank alone — strength does not reorder, it only shades. */
export function rolePrecedence(roles: RolesMap): Role | null {
  let best: Role | null = null
  for (const key in roles) {
    const strength = roles[key]
    if (!isRole(key) || strength <= 0) continue
    if (best === null || RANK[key] < RANK[best]) best = key
  }
  return best
}

/** Roles of a map sorted strongest-precedence first — the render order for a badge row. */
export function sortRoles(roles: RolesMap): Role[] {
  return Object.keys(roles)
    .filter((k): k is Role => isRole(k) && roles[k] > 0)
    .sort((a, b) => RANK[a] - RANK[b])
}

/** Largest strength in a roles map (0 if none) — the doc-page table sort key. */
export function maxStrength(roles: RolesMap): number {
  let m = 0
  for (const key in roles) {
    const s = roles[key]
    if (isRole(key) && s > m) m = s
  }
  return m
}
