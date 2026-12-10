// Runtime contracts for the static export (export/export.py writes these files from a public release of
// the dataset; the app checks them at load rather than trusting them). Every schema here is `.strict()`:
// the files are the export's own shapes, so an unknown key is drift between export.py and this file and
// must fail loudly at load, not render as `undefined`. Values copied from the release (titles, quotes,
// flags, notes, verdicts) are typed as plain strings: the export's job there is fidelity, the doc page
// shows what the release ships.
//
// Two layers:
//  - wire formats (`*WireSchema`, the bucket and verify schemas): exactly what the files hold;
//  - in-memory types the views consume (`DocRow`, `Core`, `DocDetail`, `Verify`, ...). `docs/<k>.json`
//    is columnar and index-packed on the wire; `decodeDocsChunk` turns it into `DocRow[]`, so views
//    never see the wire format.

import { z } from 'zod'
import { ROLES, ROLE_CODE } from './palette'
import type { Role } from './palette'

const int = () => z.number().int()
const count = () => z.number().int().nonnegative()

// --- core.json -----------------------------------------------------------------------------------

export const RoleDefSchema = z
  .object({
    key: z.string(),
    code: z.string(),
    cluster: z.string(),
    rank: int(),
  })
  .strict()
export type RoleDef = z.infer<typeof RoleDefSchema>

/** The release this export was made from. `documents` is the release's own row count (`release.json`
 *  `rows.out`); the export refuses to run when the corpus file disagrees. */
export const ReleaseInfoSchema = z
  .object({
    /** the Hugging Face tag, `release-YYYY-MM-DD` */
    tag: z.string(),
    /** the release id, `YYYY-MM-DD` */
    id: z.string(),
    created_at: z.string(),
    format_version: z.string(),
    documents: count(),
    /** the dataset on Hugging Face at the release tag */
    dataset_url: z.string().url(),
    /** taxonomy versions the release's ids belong to: the newest listed per vocabulary */
    taxonomies: z.object({ models: z.string(), orgs: z.string() }).strict(),
    /** the most frequent `model_roles` annotator; a few documents carry stand-ins by other models */
    annotator: z.string().nullable(),
  })
  .strict()
export type ReleaseInfo = z.infer<typeof ReleaseInfoSchema>

/** Counts over the documents of THIS export (the whole release, or the fixture's subset). */
export const CountsSchema = z
  .object({
    docs: count(),
    /** documents with at least one model at `mentioned >= 1` */
    with_models: count(),
    /** `models[]` rows with `mentioned >= 1` */
    model_rows: count(),
    /** all-zero candidate rows (rejected or unexplained matcher candidates) */
    zero_rows: count(),
    docs_with_zero_rows: count(),
    /** distinct catalogue nodes with a document at `mentioned >= 1` */
    nodes_with_docs: count(),
    /** documents with any organisation (channel or affiliation) */
    with_org: count(),
    with_channel_org: count(),
    with_affiliation_org: count(),
    with_variants: count(),
    variant_rows: count(),
    extra_rows: count(),
    /** documents whose model_roles payload carries any flag */
    with_flags: count(),
    roles_ok: count(),
    roles_empty: count(),
    roles_failed: count(),
    /** distinct author name strings (not disambiguated) */
    authors: count(),
  })
  .strict()
export type Counts = z.infer<typeof CountsSchema>

/** Shard counts: `docs/<k>.json` chunks, `doc/<bucket>.json` and `authors/<bucket>.json` buckets. */
export const ShardsSchema = z
  .object({ docs: int().positive(), detail: int().positive(), authors: int().positive() })
  .strict()
export type Shards = z.infer<typeof ShardsSchema>

/** A catalogue entry, trimmed to what the app renders. `maker` and `lab` are organisation ids. */
export const VocabNodeSchema = z
  .object({
    id: z.string(),
    kind: z.string(),
    name: z.string(),
    level: z.string().nullable(),
    parent: z.string().nullable(),
    maker: z.array(z.string()),
    lab: z.string().nullable(),
    gloss: z.string().nullable(),
    // Catalogue dates kept verbatim ("2024", "2024-03", "2024-03-11"): the granularity is the
    // information, so they are never parsed into Date here.
    released: z.string().nullable(),
    announced: z.string().nullable(),
    params_total_m: z.number().nullable(),
  })
  .strict()
export type VocabNode = z.infer<typeof VocabNodeSchema>

/** An organisation of the release's organisation vocabulary. `parent` makes the tree a document's
 *  organisation is rolled up along (a unit counts for its parent's page and column). */
export const OrgSchema = z
  .object({
    name: z.string(),
    type: z.string(),
    parent: z.string().nullable(),
    tags: z.array(z.string()),
  })
  .strict()
export type Org = z.infer<typeof OrgSchema>

/** One matrix organisation column, computed by the export from the vocabulary's tags.
 *
 *  - `frontier-lab`: a frontier lab's top-level organisation (`org`), with all its units;
 *  - `ai-safety-org`: a tagged AI-safety organisation (`org`), with its units;
 *  - `aggregate`: organisations under none of the columns above, by their top-level organisation's
 *    `types`;
 *  - `none`: documents with no organisation recorded.
 *  Columns overlap: a document counts under every column one of its organisations falls in. `docs` is
 *  the export's count, which `rollup.orgColumnResolver` re-derives; `rule` is the header tooltip. */
export const OrgColumnSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    kind: z.enum(['frontier-lab', 'ai-safety-org', 'aggregate', 'none']),
    org: z.string().nullable(),
    types: z.array(z.string()).nullable(),
    docs: count(),
    rule: z.string(),
  })
  .strict()
export type OrgColumn = z.infer<typeof OrgColumnSchema>

/** The own-publication channel table (export/channel_orgs.yaml), so a page can state the rule. */
export const ChannelOrgsSchema = z
  .object({
    mapped: z.record(z.string()),
    no_org: z.array(z.string()),
  })
  .strict()
export type ChannelOrgs = z.infer<typeof ChannelOrgsSchema>

export const CoreSchema = z
  .object({
    release: ReleaseInfoSchema,
    counts: CountsSchema,
    shards: ShardsSchema,
    roles: z.array(RoleDefSchema),
    vocab: z.record(VocabNodeSchema),
    /** every organisation referenced by a document, a maker or lab, a column or the channel table,
     *  plus their ancestors */
    orgs: z.record(OrgSchema),
    org_columns: z.array(OrgColumnSchema),
    channel_orgs: ChannelOrgsSchema,
  })
  .strict()
export type Core = z.infer<typeof CoreSchema>

// --- docs/<k>.json -------------------------------------------------------------------------------

/** Flag kinds of `model_roles.payload.flags[]` (strings `kind:node[:by]`) and their bit in
 *  `DocRow.fl`. `other` collects the flags that start with none of the documented kinds. */
export const FLAG_BITS = {
  subsumed: 1,
  bib_only: 2,
  matcher_fp: 4,
  not_found: 8,
  other: 16,
} as const
export type FlagKind = keyof typeof FLAG_BITS
export const FLAG_KINDS = Object.keys(FLAG_BITS) as FlagKind[]

/** The kind of one flag string, as the export classifies it. A documented kind is a prefix INCLUDING
 *  its colon (`subsumed:...`), as the release's FORMAT.md counts them; a bare `subsumed`, a role name
 *  or any other word is `other`. */
export function flagKind(flag: string): FlagKind {
  const colon = flag.indexOf(':')
  if (colon < 0) return 'other'
  const kind = flag.slice(0, colon)
  return kind in FLAG_BITS && kind !== 'other' ? (kind as FlagKind) : 'other'
}

/** The catalogue node a flag names: its second `:`-separated field, whatever the prefix (FORMAT.md's
 *  rule for all-zero rows with no flag or several); null when there is none. */
export function flagNode(flag: string): string | null {
  const node = flag.split(':')[1]
  return node ? node : null
}

/** One document of the whole-corpus working set, as the views consume it. Short keys keep the old
 *  names where the meaning did not change. */
export type DocRow = {
  id: string
  /** title; '' when the release has none */
  t: string
  /** first 6 byline names */
  a: string[]
  /** byline length, so "+n" is honest when `a` is truncated */
  an: number
  /** 'YYYY-MM-DD' (precision day), 'YYYY' (year_inferred), null (unknown) */
  d: string | null
  /** the providers' doc_type */
  ty: string | null
  /** model_roles.payload.doc_kind */
  dk: string | null
  /** the anchor member's channel */
  ch: string | null
  /** organisations of the own-publication channels (export/channel_orgs.yaml): the anchor channel's
   *  first if it is mapped, then the other mapped channels' in identity.channels order, deduplicated;
   *  [] when none */
  oc: string[]
  /** affiliation_orgs.payload.org_ids, release order; [] when none or not run */
  oa: string[]
  /** node_id -> {role code -> 1..4}: the models[] rows with mentioned >= 1 */
  r: Record<string, Record<string, number>>
  /** base_node_id -> {role code -> 1..4}: variant_models, max-merged per base; absent when none */
  v?: Record<string, Record<string, number>>
  /** bit mask of the flag kinds on the document (FLAG_BITS) */
  fl: number
}

/** The whole working set, in doc_id order (what `loadDocs` resolves to). */
export type Docs = DocRow[]

const PackedMapSchema = z.record(z.record(int().min(1).max(4)))

/** The in-memory row, for tests and for anyone who builds rows by hand. */
export const DocRowSchema = z
  .object({
    id: z.string(),
    t: z.string(),
    a: z.array(z.string()).max(6),
    an: count(),
    d: z.string().regex(/^\d{4}(-\d{2}-\d{2})?$/).nullable(),
    ty: z.string().nullable(),
    dk: z.string().nullable(),
    ch: z.string().nullable(),
    oc: z.array(z.string()),
    oa: z.array(z.string()),
    r: PackedMapSchema,
    v: PackedMapSchema.optional(),
    fl: int().min(0).max(31),
  })
  .strict()

const idx = () => int().nonnegative()

/** `docs/<k>.json` as written. Columns are parallel arrays of length `n`. `ty`, `dk` and `ch` hold an
 *  index (or null) and `oc` and `oa` lists of indexes into the chunk's own `tables`; `r` and `v` are, per document, flat lists
 *  `[node index, packed strengths, node index, packed strengths, ...]` where packed strengths are one
 *  integer whose decimal digit i (units first) is the strength of role i in palette.ts `ROLES` order.
 *  The refinement checks every length and index, so a chunk that parses always decodes. */
export const DocsChunkWireSchema = z
  .object({
    format: z.literal('docs-1'),
    chunk: idx(),
    chunks: int().positive(),
    n: count(),
    tables: z
      .object({
        ch: z.array(z.string()),
        dk: z.array(z.string()),
        ty: z.array(z.string()),
        node: z.array(z.string()),
        org: z.array(z.string()),
      })
      .strict(),
    cols: z
      .object({
        id: z.array(z.string()),
        t: z.array(z.string()),
        a: z.array(z.array(z.string())),
        an: z.array(count()),
        d: z.array(z.string().nullable()),
        ty: z.array(idx().nullable()),
        dk: z.array(idx().nullable()),
        ch: z.array(idx().nullable()),
        oc: z.array(z.array(idx())),
        oa: z.array(z.array(idx())),
        r: z.array(z.array(idx())),
        v: z.array(z.array(idx())),
        fl: z.array(int().min(0).max(31)),
      })
      .strict(),
  })
  .strict()
  .superRefine((w, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message })
    for (const [name, col] of Object.entries(w.cols)) {
      if (col.length !== w.n) issue(['cols', name], `length ${col.length}, n is ${w.n}`)
    }
    const inRange = (col: 'ty' | 'dk' | 'ch', table: 'ty' | 'dk' | 'ch') => {
      w.cols[col].forEach((i, row) => {
        if (i !== null && i >= w.tables[table].length) issue(['cols', col, row], `index ${i} out of range`)
      })
    }
    inRange('ty', 'ty')
    inRange('dk', 'dk')
    inRange('ch', 'ch')
    for (const col of ['oc', 'oa'] as const) {
      w.cols[col].forEach((list, row) => {
        for (const i of list) if (i >= w.tables.org.length) issue(['cols', col, row], `index ${i} out of range`)
      })
    }
    for (const col of ['r', 'v'] as const) {
      w.cols[col].forEach((flat, row) => {
        if (flat.length % 2 !== 0) issue(['cols', col, row], 'odd length')
        for (let j = 0; j + 1 < flat.length; j += 2) {
          if (flat[j] >= w.tables.node.length) issue(['cols', col, row], `node index ${flat[j]} out of range`)
          if (!validPacked(flat[j + 1])) issue(['cols', col, row], `packed strengths ${flat[j + 1]} invalid`)
        }
      })
    }
  })
export type DocsChunkWire = z.infer<typeof DocsChunkWireSchema>

const ROLE_CODES: readonly string[] = ROLES.map((r) => ROLE_CODE[r])
const MAX_PACKED = 10 ** ROLES.length
const validPackedCache = new Set<number>()

/** Every digit 0..4, at most one digit per role, not all zero. */
function validPacked(packed: number): boolean {
  if (validPackedCache.has(packed)) return true
  if (!Number.isSafeInteger(packed) || packed <= 0 || packed >= MAX_PACKED) return false
  for (let x = packed; x > 0; x = Math.floor(x / 10)) if (x % 10 > 4) return false
  validPackedCache.add(packed)
  return true
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

function checkExactKeys(o: Record<string, unknown>, keys: readonly string[], prefix: string): string | null {
  for (const k of keys) {
    if (!hasOwn(o, k)) return `${prefix ? `${prefix}.` : ''}${k} Required`
  }
  if (Object.keys(o).length !== keys.length) {
    for (const k of Object.keys(o)) {
      if (!keys.includes(k)) return `${prefix || '<root>'} Unrecognized key(s) in object: '${k}'`
    }
  }
  return null
}

const DOCS_WIRE_KEYS = ['format', 'chunk', 'chunks', 'n', 'tables', 'cols'] as const
const DOCS_TABLE_KEYS = ['ch', 'dk', 'ty', 'node', 'org'] as const
const DOCS_COL_KEYS = ['id', 't', 'a', 'an', 'd', 'ty', 'dk', 'ch', 'oc', 'oa', 'r', 'v', 'fl'] as const

/** Strict single-pass validator equivalent to `DocsChunkWireSchema`, used on the hot `loadDocs()` path
 *  to avoid per-element Zod allocation across 40k+ rows while enforcing every invariant. */
export function parseDocsChunkWire(
  raw: unknown,
): { ok: true; data: DocsChunkWire } | { ok: false; error: string } {
  if (!isPlainObject(raw)) return { ok: false, error: '<root> Expected object' }
  const rootKeysErr = checkExactKeys(raw, DOCS_WIRE_KEYS, '')
  if (rootKeysErr) return { ok: false, error: rootKeysErr }
  if (raw.format !== 'docs-1') return { ok: false, error: "format Invalid literal value, expected 'docs-1'" }
  if (!isNonNegInt(raw.chunk)) return { ok: false, error: 'chunk Expected non-negative integer' }
  if (!isPosInt(raw.chunks)) return { ok: false, error: 'chunks Expected positive integer' }
  if (!isNonNegInt(raw.n)) return { ok: false, error: 'n Expected non-negative integer' }
  const n = raw.n

  const tables = raw.tables
  if (!isPlainObject(tables)) return { ok: false, error: 'tables Expected object' }
  const tablesErr = checkExactKeys(tables, DOCS_TABLE_KEYS, 'tables')
  if (tablesErr) return { ok: false, error: tablesErr }
  for (const name of DOCS_TABLE_KEYS) {
    const arr = tables[name]
    if (!Array.isArray(arr)) return { ok: false, error: `tables.${name} Expected array` }
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] !== 'string') return { ok: false, error: `tables.${name}.${i} Expected string` }
    }
  }
  const chLen = (tables.ch as string[]).length
  const dkLen = (tables.dk as string[]).length
  const tyLen = (tables.ty as string[]).length
  const nodeLen = (tables.node as string[]).length
  const orgLen = (tables.org as string[]).length

  const cols = raw.cols
  if (!isPlainObject(cols)) return { ok: false, error: 'cols Expected object' }
  const colsErr = checkExactKeys(cols, DOCS_COL_KEYS, 'cols')
  if (colsErr) return { ok: false, error: colsErr }
  for (const name of DOCS_COL_KEYS) {
    const col = cols[name]
    if (!Array.isArray(col)) return { ok: false, error: `cols.${name} Expected array` }
    if (col.length !== n) return { ok: false, error: `cols.${name} length ${col.length}, n is ${n}` }
  }

  const colId = cols.id as unknown[]
  const colT = cols.t as unknown[]
  const colA = cols.a as unknown[]
  const colAn = cols.an as unknown[]
  const colD = cols.d as unknown[]
  const colTy = cols.ty as unknown[]
  const colDk = cols.dk as unknown[]
  const colCh = cols.ch as unknown[]
  const colOc = cols.oc as unknown[]
  const colOa = cols.oa as unknown[]
  const colR = cols.r as unknown[]
  const colV = cols.v as unknown[]
  const colFl = cols.fl as unknown[]

  for (let i = 0; i < n; i++) {
    if (typeof colId[i] !== 'string') return { ok: false, error: `cols.id.${i} Expected string` }
    if (typeof colT[i] !== 'string') return { ok: false, error: `cols.t.${i} Expected string` }

    const authors = colA[i]
    if (!Array.isArray(authors)) return { ok: false, error: `cols.a.${i} Expected array` }
    for (let j = 0; j < authors.length; j++) {
      if (typeof authors[j] !== 'string') return { ok: false, error: `cols.a.${i}.${j} Expected string` }
    }

    if (!isNonNegInt(colAn[i])) return { ok: false, error: `cols.an.${i} Expected non-negative integer` }

    const d = colD[i]
    if (d !== null && typeof d !== 'string') return { ok: false, error: `cols.d.${i} Expected string or null` }

    const ty = colTy[i]
    if (ty !== null) {
      if (!isNonNegInt(ty)) return { ok: false, error: `cols.ty.${i} Expected non-negative integer or null` }
      if (ty >= tyLen) return { ok: false, error: `cols.ty.${i} index ${ty} out of range` }
    }
    const dk = colDk[i]
    if (dk !== null) {
      if (!isNonNegInt(dk)) return { ok: false, error: `cols.dk.${i} Expected non-negative integer or null` }
      if (dk >= dkLen) return { ok: false, error: `cols.dk.${i} index ${dk} out of range` }
    }
    const ch = colCh[i]
    if (ch !== null) {
      if (!isNonNegInt(ch)) return { ok: false, error: `cols.ch.${i} Expected non-negative integer or null` }
      if (ch >= chLen) return { ok: false, error: `cols.ch.${i} index ${ch} out of range` }
    }

    const oc = colOc[i]
    if (!Array.isArray(oc)) return { ok: false, error: `cols.oc.${i} Expected array` }
    for (let j = 0; j < oc.length; j++) {
      const idxVal = oc[j]
      if (!isNonNegInt(idxVal)) return { ok: false, error: `cols.oc.${i}.${j} Expected non-negative integer` }
      if (idxVal >= orgLen) return { ok: false, error: `cols.oc.${i} index ${idxVal} out of range` }
    }

    const oa = colOa[i]
    if (!Array.isArray(oa)) return { ok: false, error: `cols.oa.${i} Expected array` }
    for (let j = 0; j < oa.length; j++) {
      const idxVal = oa[j]
      if (!isNonNegInt(idxVal)) return { ok: false, error: `cols.oa.${i}.${j} Expected non-negative integer` }
      if (idxVal >= orgLen) return { ok: false, error: `cols.oa.${i} index ${idxVal} out of range` }
    }

    const rFlat = colR[i]
    if (!Array.isArray(rFlat)) return { ok: false, error: `cols.r.${i} Expected array` }
    if (rFlat.length % 2 !== 0) return { ok: false, error: `cols.r.${i} odd length` }
    for (let j = 0; j < rFlat.length; j += 2) {
      const nodeIdx = rFlat[j]
      const packed = rFlat[j + 1]
      if (!isNonNegInt(nodeIdx)) return { ok: false, error: `cols.r.${i}.${j} Expected non-negative integer` }
      if (nodeIdx >= nodeLen) return { ok: false, error: `cols.r.${i} node index ${nodeIdx} out of range` }
      if (!isNonNegInt(packed) || !validPacked(packed)) {
        return { ok: false, error: `cols.r.${i} packed strengths ${String(packed)} invalid` }
      }
    }

    const vFlat = colV[i]
    if (!Array.isArray(vFlat)) return { ok: false, error: `cols.v.${i} Expected array` }
    if (vFlat.length % 2 !== 0) return { ok: false, error: `cols.v.${i} odd length` }
    for (let j = 0; j < vFlat.length; j += 2) {
      const nodeIdx = vFlat[j]
      const packed = vFlat[j + 1]
      if (!isNonNegInt(nodeIdx)) return { ok: false, error: `cols.v.${i}.${j} Expected non-negative integer` }
      if (nodeIdx >= nodeLen) return { ok: false, error: `cols.v.${i} node index ${nodeIdx} out of range` }
      if (!isNonNegInt(packed) || !validPacked(packed)) {
        return { ok: false, error: `cols.v.${i} packed strengths ${String(packed)} invalid` }
      }
    }

    const fl = colFl[i]
    if (!isNonNegInt(fl) || fl > 31) return { ok: false, error: `cols.fl.${i} Expected integer in 0..31` }
  }

  return { ok: true, data: raw as DocsChunkWire }
}

/** Packed strengths -> {role code -> strength}, nonzero only. */
export function unpackStrengths(packed: number): Record<string, number> {
  const out: Record<string, number> = {}
  let x = packed
  for (let i = 0; x > 0 && i < ROLE_CODES.length; i++) {
    const s = x % 10
    if (s > 0) out[ROLE_CODES[i]] = s
    x = Math.floor(x / 10)
  }
  return out
}

// Decoded role-code maps shared across rows with identical packed integers (~400 distinct combinations
// across 40k+ documents). Frozen so callers cannot accidentally mutate a shared entry.
const sharedPackedRoles = new Map<number, Record<string, number>>()

function unpackStrengthsShared(packed: number): Record<string, number> {
  let hit = sharedPackedRoles.get(packed)
  if (!hit) {
    hit = Object.freeze(unpackStrengths(packed))
    sharedPackedRoles.set(packed, hit)
  }
  return hit
}

/** {role code -> strength} -> packed strengths (the export's encoding; for tests and fixtures). */
export function packStrengths(codes: Readonly<Record<string, number>>): number {
  let packed = 0
  ROLES.forEach((role: Role, i) => {
    packed += (codes[ROLE_CODE[role]] ?? 0) * 10 ** i
  })
  return packed
}

function unpackMap(flat: readonly number[], nodes: readonly string[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (let j = 0; j + 1 < flat.length; j += 2) out[nodes[flat[j]]] = unpackStrengthsShared(flat[j + 1])
  return out
}

function mapIndexes(idxs: readonly number[], table: readonly string[]): string[] {
  const len = idxs.length
  if (len === 0) return []
  const out = new Array<string>(len)
  for (let j = 0; j < len; j++) out[j] = table[idxs[j]]
  return out
}

/** One parsed chunk -> its rows, in file order. */
export function decodeDocsChunk(w: DocsChunkWire): DocRow[] {
  const { tables, cols } = w
  const tTy = tables.ty
  const tDk = tables.dk
  const tCh = tables.ch
  const tOrg = tables.org
  const tNode = tables.node
  const cId = cols.id
  const cT = cols.t
  const cA = cols.a
  const cAn = cols.an
  const cD = cols.d
  const cTy = cols.ty
  const cDk = cols.dk
  const cCh = cols.ch
  const cOc = cols.oc
  const cOa = cols.oa
  const cR = cols.r
  const cV = cols.v
  const cFl = cols.fl

  const rows: DocRow[] = new Array(w.n)
  for (let i = 0; i < w.n; i++) {
    const tyIdx = cTy[i]
    const dkIdx = cDk[i]
    const chIdx = cCh[i]
    const rFlat = cR[i]
    const vFlat = cV[i]
    const row: DocRow = {
      id: cId[i],
      t: cT[i],
      a: cA[i],
      an: cAn[i],
      d: cD[i],
      ty: tyIdx === null ? null : tTy[tyIdx],
      dk: dkIdx === null ? null : tDk[dkIdx],
      ch: chIdx === null ? null : tCh[chIdx],
      oc: mapIndexes(cOc[i], tOrg),
      oa: mapIndexes(cOa[i], tOrg),
      r: rFlat.length === 0 ? {} : unpackMap(rFlat, tNode),
      fl: cFl[i],
    }
    if (vFlat.length > 0) row.v = unpackMap(vFlat, tNode)
    rows[i] = row
  }
  return rows
}

// --- doc/<bucket>.json ---------------------------------------------------------------------------

const RoleStrengthsSchema = z.record(z.enum(ROLES), int().min(1).max(4))
export type RoleStrengths = z.infer<typeof RoleStrengthsSchema>

/** One organisation of a document with the basis it rests on. `channel`: published on the
 *  organisation's own blog or card page; `affiliation`: named in the byline affiliations, with
 *  `surface` the first affiliation string as written that names it. An organisation can appear
 *  twice, once per basis. */
export const DocOrgSchema = z
  .object({
    org: z.string(),
    basis: z.enum(['channel', 'affiliation']),
    surface: z.string().optional(),
  })
  .strict()
export type DocOrg = z.infer<typeof DocOrgSchema>
export type OrgBasis = DocOrg['basis']

export const DocMetaSchema = z
  .object({
    id: z.string(),
    /** as released: null for the few documents without a title */
    title: z.string().nullable(),
    /** the full byline */
    authors: z.array(z.string()),
    /** 'YYYY-MM-DD' as released; a year_inferred date is the providers' 1 January placeholder */
    published_date: z.string().nullable(),
    published_precision: z.enum(['day', 'year_inferred', 'unknown']),
    /** the providers' doc_type */
    doc_type: z.string().nullable(),
    /** annotations.doc_class.payload.doc_type (the screen call's reading) */
    doc_class_type: z.string().nullable(),
    channels: z.array(z.string()),
    /** the anchor member's channel */
    channel: z.string(),
    url: z.string().nullable(),
    /** channel organisation first, then the affiliation organisations in release order */
    orgs: z.array(DocOrgSchema),
  })
  .strict()
export type DocMeta = z.infer<typeof DocMetaSchema>

export const ScreenSchema = z
  .object({
    /** stack_relevance verdict */
    stack: z.string().nullable(),
    /** shallow_review_relevance verdict */
    shallow_review: z.string().nullable(),
    /** the screen call's free-text reasoning */
    reasoning: z.string().nullable(),
  })
  .strict()
export type Screen = z.infer<typeof ScreenSchema>

export const EvidenceSchema = z
  .object({
    roles: z.array(z.string()),
    quote: z.string(),
  })
  .strict()
export type Evidence = z.infer<typeof EvidenceSchema>

/** A `models[]` row with `mentioned >= 1`. `matched_node_id` is present only where the annotator
 *  graded a more specific node than the matcher found; `note` only where the release has one. */
export const ModelRowSchema = z
  .object({
    node_id: z.string(),
    matched_node_id: z.string().optional(),
    roles: RoleStrengthsSchema,
    evidence: z.array(EvidenceSchema),
    note: z.string().optional(),
  })
  .strict()
export type ModelRow = z.infer<typeof ModelRowSchema>

/** A named derivative of a catalogue model (fine-tune, size) the document engages with. */
export const VariantModelSchema = z
  .object({
    base_node_id: z.string(),
    names_as_written: z.array(z.string()),
    quote: z.string(),
    roles: RoleStrengthsSchema,
  })
  .strict()
export type VariantModel = z.infer<typeof VariantModelSchema>

/** An off-catalogue model; `node_id` when exactly one catalogue node resolves the name. */
export const ExtraModelSchema = z
  .object({
    name_as_written: z.string(),
    quote: z.string(),
    roles: RoleStrengthsSchema,
    node_id: z.string().optional(),
  })
  .strict()
export type ExtraModel = z.infer<typeof ExtraModelSchema>

/** The model_roles record. Lists are null where the release ships them null (status
 *  failed_permanent: no answer exists); `zero` lists the all-zero candidate rows' node ids in order. */
export const RolesDetailSchema = z
  .object({
    status: z.string(),
    error_class: z.string().nullable(),
    annotator: z.string().nullable(),
    /** pipeline | override (a stand-in annotation) | mixed */
    provenance: z.string(),
    doc_kind: z.string().nullable(),
    flags: z.array(z.string()).nullable(),
    models: z.array(ModelRowSchema).nullable(),
    zero: z.array(z.string()).nullable(),
    variant_models: z.array(VariantModelSchema).nullable(),
    extra_models: z.array(ExtraModelSchema).nullable(),
  })
  .strict()
export type RolesDetail = z.infer<typeof RolesDetailSchema>

/** [surface as matched, occurrences], first-seen order. */
export const SurfaceCountSchema = z.tuple([z.string(), int().positive()])
export type SurfaceCount = z.infer<typeof SurfaceCountSchema>

export const MatchNodeSchema = z
  .object({ strong: z.array(SurfaceCountSchema), weak: z.array(SurfaceCountSchema) })
  .strict()
export type MatchNode = z.infer<typeof MatchNodeSchema>

export const AmbiguousMatchSchema = z
  .object({ text: z.string(), candidates: z.array(z.string()), match_class: z.string() })
  .strict()
export type AmbiguousMatch = z.infer<typeof AmbiguousMatchSchema>

/** The name matcher's hits (model_name_matches), per node as distinct surfaces with counts. */
export const MatchesSchema = z
  .object({
    status: z.string(),
    nodes: z.record(MatchNodeSchema),
    ambiguous: z.array(AmbiguousMatchSchema).nullable(),
  })
  .strict()
export type Matches = z.infer<typeof MatchesSchema>

export const DocDetailSchema = z
  .object({
    meta: DocMetaSchema,
    screen: ScreenSchema,
    roles: RolesDetailSchema,
    matches: MatchesSchema.nullable(),
  })
  .strict()
export type DocDetail = z.infer<typeof DocDetailSchema>

/** `doc/<bucket>.json`: the details of the documents whose id hashes to the bucket (shard.ts). */
export const DocBucketSchema = z.record(DocDetailSchema)
export type DocBucket = z.infer<typeof DocBucketSchema>

// --- authors/<bucket>.json -----------------------------------------------------------------------

/** Inverted index over the FULL bylines, `{name: [doc_id, ...]}` in doc_id order, for the names that
 *  hash to the bucket. Names are the release's strings: not normalised, not disambiguated, so one key
 *  can be two people and one person can be several keys. */
export const AuthorBucketSchema = z.record(z.array(z.string()).min(1))
export type AuthorBucket = z.infer<typeof AuthorBucketSchema>

// --- verify.json ---------------------------------------------------------------------------------

export const VerifyTotalsSchema = z
  .object({
    docs: count(),
    roles_ok: count(),
    roles_empty: count(),
    roles_failed: count(),
    model_rows: count(),
    zero_rows: count(),
    docs_with_zero_rows: count(),
    docs_with_flags: count(),
    /** flag strings in all */
    flags: count(),
    // FORMAT.md, Known inconsistencies: "an all-zero candidate row of model_roles carries no flag or
    // several". A flag names a node when its second `:` field is the node id, whatever its prefix.
    /** all-zero rows no flag names */
    zero_rows_unflagged: count(),
    /** all-zero rows two or more flags name */
    zero_rows_multi_flagged: count(),
    /** documents with an all-zero row that carries no flag or several */
    docs_with_irregular_zero_rows: count(),
    variant_rows: count(),
    extra_rows: count(),
  })
  .strict()
export type VerifyTotals = z.infer<typeof VerifyTotalsSchema>

export const FlagKindCountsSchema = z
  .object({ subsumed: count(), bib_only: count(), matcher_fp: count(), not_found: count(), other: count() })
  .strict()

/** A node with many all-zero candidate rows: `rows` all its candidate rows, `zero_rows` the all-zero
 *  ones, `by_flag` those rows by the documented kind of flag naming the node (a row named by two kinds
 *  counts under both) and `none`: rows no flag of a documented kind names. `none` therefore also holds
 *  the rows named only by flags of another form, which `totals.zero_rows_unflagged` does not count. */
export const RejectedNodeSchema = z
  .object({
    node: z.string(),
    rows: count(),
    zero_rows: count(),
    by_flag: z
      .object({ subsumed: count(), bib_only: count(), matcher_fp: count(), not_found: count(), none: count() })
      .strict(),
  })
  .strict()
export type RejectedNode = z.infer<typeof RejectedNodeSchema>

/** One row of the release's own annotation-quality table, strings verbatim. */
export const QualityRowSchema = z
  .object({
    judgement: z.string(),
    reference: z.string(),
    n: z.string(),
    precision: z.string(),
    recall: z.string(),
    f1: z.string(),
  })
  .strict()
export type QualityRow = z.infer<typeof QualityRowSchema>

export const VerifySchema = z
  .object({
    totals: VerifyTotalsSchema,
    flag_kinds: FlagKindCountsSchema,
    rejected_nodes: z.array(RejectedNodeSchema),
    /** model_roles annotator -> documents */
    annotators: z.record(count()),
    /** model_roles provenance -> documents */
    provenance: z.record(count()),
    quality: z.array(QualityRowSchema),
  })
  .strict()
export type Verify = z.infer<typeof VerifySchema>

// --- export-summary.json (a build record; the app does not load it) -------------------------------

const SizedPathSchema = z.object({ path: z.string(), bytes: count() }).strict()

export const ExportSummarySchema = z
  .object({
    release: z.string(),
    taxonomies: z.object({ models: z.string(), orgs: z.string() }).strict(),
    counts: CountsSchema,
    shards: ShardsSchema,
    files: count(),
    bytes: count(),
    largest: SizedPathSchema,
    largest_docs_chunk: SizedPathSchema,
    largest_detail_bucket: SizedPathSchema,
    docs_chunks_bytes: count(),
    note: z.string(),
    /** the #/techniques files (techContracts.ts); absent from an export without them */
    techniques: z.record(z.unknown()).optional(),
  })
  .strict()
export type ExportSummary = z.infer<typeof ExportSummarySchema>
