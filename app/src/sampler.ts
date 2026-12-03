// The spot-check page's random-document sampler: predicate, seeded PRNG, and the URL encoding that
// makes one draw shareable.
//
// Determinism is the whole point. "Random doc with built_on >= 3" is only useful for review if the
// reviewer can paste the URL into a message and the other person sees the SAME ten documents — so
// there is no `Math.random` and no `Date.now` anywhere in this file, the seed lives in the hash, and
// "draw again" walks a seed CHAIN whose every step is reproducible from the URL that names it.

import type { DocRow, FlagKind } from './contracts'
import { FLAG_BITS, FLAG_KINDS } from './contracts'
import { expandCodes, isRole } from './palette'

// --- PRNG ----------------------------------------------------------------------------------------

/** xmur3 string hash → uint32 seed. Any string works as a seed, so the URL can carry `s=llama-audit`
 *  as easily as `s=7`. */
export function hashSeed(s: string): number {
  let h = 1779033703 ^ s.length
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 3432918353)
    h = (h << 13) | (h >>> 19)
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507)
  h = Math.imul(h ^ (h >>> 13), 3266489909)
  return (h ^= h >>> 16) >>> 0
}

/** mulberry32 — 32-bit state, uniform enough for picking documents to read and short enough to be
 *  obviously deterministic. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** The next seed in the chain. `draw again` uses this rather than a clock or `Math.random`: the
 *  reviewer who clicks three times can still hand over the URL of the third draw, and it will
 *  reproduce. */
export function nextSeed(seed: string): string {
  return (((mulberry32(hashSeed(seed))() * 4294967296) >>> 0) >>> 0).toString(36)
}

/** `n` items drawn without replacement, deterministic in `(items order, n, seed)`.
 *
 *  Partial Fisher–Yates over indices: O(n) swaps rather than a shuffle of the whole (up to 43,826
 *  element) candidate list, and — the property the test pins — the first k of a draw of size k+1 is
 *  NOT required to equal a draw of size k, so no caller can accidentally depend on that. */
export function sampleSeeded<T>(items: readonly T[], n: number, seed: string): T[] {
  const rnd = mulberry32(hashSeed(seed))
  const idx = items.map((_, i) => i)
  const k = Math.max(0, Math.min(Math.floor(n), idx.length))
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rnd() * (idx.length - i))
    const tmp = idx[i]
    idx[i] = idx[j]
    idx[j] = tmp
  }
  return idx.slice(0, k).map((i) => items[i])
}

// --- predicate -----------------------------------------------------------------------------------

/** Whether the document has model roles: a model at strength 1 or more (with `includeVariants`, a
 *  variant model counts too). */
export type ModelsFilter = 'any' | 'with' | 'without'

export interface SamplerState {
  seed: string
  /** how many docs to draw */
  n: number
  models: ModelsFilter
  /** a flag kind the doc must carry, `''` for no constraint */
  flagKind: FlagKind | ''
  /** some role on some node at >= this strength; 0 for no constraint */
  minStrength: number
  /** exact channel, `''` for no constraint */
  channel: string
  /** fold `v` (variant_models) rows into the model-roles and strength tests */
  includeVariants: boolean
}

export const DEFAULT_SAMPLER: SamplerState = {
  seed: '1',
  n: 10,
  models: 'any',
  flagKind: '',
  minStrength: 0,
  channel: '',
  includeVariants: false,
}

export const DRAW_SIZES: readonly number[] = [5, 10, 25, 50]

/** Largest role strength anywhere on the doc. Reads the packed `r` (and `v`) maps through
 *  `expandCodes`, so a role code this build does not know is dropped and reported rather than
 *  silently satisfying a `>= 4` predicate. */
export function maxRoleStrength(doc: DocRow, includeVariants: boolean): number {
  let max = 0
  const packedMaps = includeVariants && doc.v ? [doc.r, doc.v] : [doc.r]
  for (const packed of packedMaps) {
    for (const codes of Object.values(packed)) {
      for (const [role, strength] of Object.entries(expandCodes(codes))) {
        if (isRole(role) && strength > max) max = strength
      }
    }
  }
  return max
}

/** Does the document have model roles (a model at strength 1 or more; with `includeVariants`, a
 *  variant model counts too)? */
export function hasModelRoles(doc: DocRow, includeVariants: boolean): boolean {
  if (Object.keys(doc.r).length > 0) return true
  return includeVariants && doc.v !== undefined && Object.keys(doc.v).length > 0
}

/** Does the doc satisfy every active clause? Absent clauses (`''`, `0`, `'any'`) do not constrain. */
export function matchesSampler(doc: DocRow, s: SamplerState): boolean {
  if (s.models !== 'any' && hasModelRoles(doc, s.includeVariants) !== (s.models === 'with')) return false
  if (s.channel && doc.ch !== s.channel) return false
  if (s.flagKind && (doc.fl & FLAG_BITS[s.flagKind]) === 0) return false
  if (s.minStrength > 0 && maxRoleStrength(doc, s.includeVariants) < s.minStrength) return false
  return true
}

/** Every doc matching the predicate, in corpus order. The sampler draws from this; the page also
 *  shows its size, which is an exact count over the corpus, not an estimate from the draw. */
export function matchingDocs(docs: readonly DocRow[], s: SamplerState): DocRow[] {
  return docs.filter((d) => matchesSampler(d, s))
}

// --- URL encoding --------------------------------------------------------------------------------
// The state rides in the hash so a draw is a link. It goes in the SEGMENT after the route
// (`#/verify/s=8k1;f=not_found;m=3`) and not in a `?query`, because `parseRoute` splits the hash on
// `/` and would read `#/verify?x=1` as an unknown route; the `verify` case ignores everything after
// its own segment, so this needs no change to the shared router.

/** State → the hash tail. Only non-default clauses are emitted, so an untouched sampler produces
 *  `#/verify/s=1` and a reader can see at a glance what a shared link constrains. */
export function encodeSamplerState(s: SamplerState): string {
  const out: string[] = [`s=${encodeURIComponent(s.seed)}`]
  if (s.n !== DEFAULT_SAMPLER.n) out.push(`n=${s.n}`)
  // `g=g` / `g=u` keep the letters of the earlier graded/ungraded clause, so old links still open.
  if (s.models !== 'any') out.push(`g=${s.models === 'with' ? 'g' : 'u'}`)
  if (s.flagKind) out.push(`f=${encodeURIComponent(s.flagKind)}`)
  if (s.minStrength > 0) out.push(`m=${s.minStrength}`)
  if (s.channel) out.push(`c=${encodeURIComponent(s.channel)}`)
  if (s.includeVariants) out.push('v=1')
  return out.join(';')
}

/** The hash tail → state, tolerantly: an unknown key, a missing value or a number out of range
 *  falls back to the default for that clause instead of throwing. A shared link written by a later
 *  version of this page must still open. */
export function decodeSamplerState(tail: string): SamplerState {
  const s: SamplerState = { ...DEFAULT_SAMPLER }
  for (const part of tail.split(';')) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const key = part.slice(0, i)
    let value: string
    try {
      value = decodeURIComponent(part.slice(i + 1))
    } catch {
      continue // a malformed %-escape in a pasted link is not a reason to render nothing
    }
    switch (key) {
      case 's':
        if (value) s.seed = value
        break
      case 'n': {
        const n = Number(value)
        if (Number.isFinite(n) && n >= 1) s.n = Math.min(500, Math.floor(n))
        break
      }
      case 'g':
        if (value === 'g') s.models = 'with'
        else if (value === 'u') s.models = 'without'
        break
      case 'f':
        if ((FLAG_KINDS as readonly string[]).includes(value)) s.flagKind = value as FlagKind
        break
      case 'm': {
        const m = Number(value)
        if (Number.isFinite(m) && m >= 1 && m <= 4) s.minStrength = Math.floor(m)
        break
      }
      case 'c':
        s.channel = value
        break
      case 'v':
        s.includeVariants = value === '1'
        break
      default:
        break // unknown key: ignore, do not fail the link
    }
  }
  return s
}

export const VERIFY_HASH_PREFIX = '#/verify'

/** The full hash for a state — what the address bar shows and what a reviewer copies. */
export function samplerHash(s: SamplerState): string {
  return `${VERIFY_HASH_PREFIX}/${encodeSamplerState(s)}`
}

/** Pull the sampler state out of a `#/verify/...` hash. Anything that is not this route, or has no
 *  tail, yields the defaults — including the default seed, so the page always shows a real draw. */
export function samplerFromHash(hash: string): SamplerState {
  const parts = hash.replace(/^#\/?/, '').split('/')
  if (parts[0] !== 'verify') return { ...DEFAULT_SAMPLER }
  const tail = parts.slice(1).join('/')
  return tail ? decodeSamplerState(tail) : { ...DEFAULT_SAMPLER }
}
