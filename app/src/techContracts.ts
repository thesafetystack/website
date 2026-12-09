// Runtime contracts for the files of the `#/techniques` view (export/export.py, section "techniques"):
//
//   techniques.json      the technique grouping (a DRAFT editorial grouping of the release's techniques
//                        taxonomy), the techniques with their group, the two model column sets, counts
//   techs/<k>.json       per document its technique rows, aligned row by row with docs/<k>.json
//   tdoc/<bucket>.json   per document its technique rows as released (quotes, flags, notes)
//
// Kept apart from contracts.ts so that the view and its data can be removed without touching the rest.
// Same conventions: every schema `.strict()`, wire format and in-memory type separate, the wire refined
// so that a chunk that parses always decodes.

import { z } from 'zod'

const int = () => z.number().int()
const count = () => z.number().int().nonnegative()
const idx = () => int().nonnegative()

/** The release's own field order of the technique `roles` struct, which is also the digit order of the
 *  packed strengths in techs/<k>.json (export.py TECH_ROLE_NAMES). */
export const TECH_ROLES = [
  'mentioned',
  'cited_work',
  'discussed',
  'used',
  'evaluated',
  'modified',
  'introduced',
  'analyzed',
  'attested_use',
  'suspected_use',
  'considered',
  'critiqued',
] as const
export type TechRole = (typeof TECH_ROLES)[number]

// --- techniques.json -------------------------------------------------------------------------------

export const TechFamilySchema = z
  .object({ id: z.string(), kind: z.string(), short: z.string(), name: z.string(), definition: z.string() })
  .strict()
export type TechFamily = z.infer<typeof TechFamilySchema>

export const TechGroupSchema = z
  .object({
    id: z.string(),
    family: z.string(),
    kind: z.string(),
    short: z.string(),
    name: z.string(),
    definition: z.string(),
  })
  .strict()
export type TechGroup = z.infer<typeof TechGroupSchema>

export const TechniqueSchema = z
  .object({ id: z.string(), name: z.string(), kind: z.string(), group: z.string() })
  .strict()
export type Technique = z.infer<typeof TechniqueSchema>

export const ModelColumnSchema = z.object({ key: z.string(), label: z.string(), docs: count() }).strict()
export type ModelColumn = z.infer<typeof ModelColumnSchema>

export const TechCountsSchema = z
  .object({
    docs: count(),
    status: z.object({ ok: count(), empty: count(), failed_permanent: count() }).strict(),
    docs_with_any_row: count(),
    docs_with_technique: count(),
    docs_with_used: count(),
    rows_all: count(),
    technique_rows: count(),
    group_node_rows: count(),
    quote_unverified_rows: count(),
    quote_unverified_rows_all: count(),
    taxonomy_versions: z.record(count()),
  })
  .strict()
export type TechCounts = z.infer<typeof TechCountsSchema>

export const TechniquesSchema = z
  .object({
    format: z.literal('techniques-1'),
    release: z.string(),
    taxonomy: z
      .object({
        name: z.literal('techniques'),
        version: z.string(),
        sha256: z.string(),
        techniques: count(),
        group_nodes: count(),
      })
      .strict(),
    grouping: z
      .object({
        file: z.string(),
        schema: z.string(),
        version: z.string(),
        status: z.string().nullable(),
        updated: z.string().nullable(),
        description: z.string().nullable(),
        method: z.string().nullable(),
        for: z.object({ version: z.string(), sha256: z.string() }).strict(),
      })
      .strict(),
    kinds: z.array(z.string()).min(1),
    families: z.array(TechFamilySchema),
    groups: z.array(TechGroupSchema),
    techniques: z.array(TechniqueSchema),
    group_nodes: z.array(z.object({ id: z.string(), name: z.string(), definition: z.string().nullable() }).strict()),
    roles: z.array(z.string()),
    model_columns: z
      .object({
        rule: z.string(),
        families: z.array(ModelColumnSchema).min(1),
        makers: z.array(ModelColumnSchema).min(1),
      })
      .strict(),
    counts: TechCountsSchema,
    shards: z.object({ techs: int().positive(), tdoc: int().positive() }).strict(),
  })
  .strict()
  .superRefine((t, ctx) => {
    // The hierarchy is a strict partition: every reference resolves, every kind agrees. The export
    // checks the same against the taxonomy; this catches a file that drifted after the export.
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message })
    if (t.roles.join() !== TECH_ROLES.join()) issue(['roles'], `role order ${t.roles.join()} is not the app's`)
    const kinds = new Set(t.kinds)
    const fams = new Map(t.families.map((f) => [f.id, f]))
    const groups = new Map(t.groups.map((g) => [g.id, g]))
    t.families.forEach((f, i) => {
      if (!kinds.has(f.kind)) issue(['families', i, 'kind'], `unknown kind ${f.kind}`)
    })
    t.groups.forEach((g, i) => {
      const f = fams.get(g.family)
      if (!f) issue(['groups', i, 'family'], `unknown family ${g.family}`)
      else if (f.kind !== g.kind) issue(['groups', i, 'kind'], `kind ${g.kind}, family ${f.id} is ${f.kind}`)
    })
    const members = new Map<string, number>()
    t.techniques.forEach((x, i) => {
      const g = groups.get(x.group)
      if (!g) issue(['techniques', i, 'group'], `unknown group ${x.group}`)
      else if (g.kind !== x.kind) issue(['techniques', i, 'kind'], `kind ${x.kind}, group ${g.id} is ${g.kind}`)
      members.set(x.group, (members.get(x.group) ?? 0) + 1)
    })
    t.groups.forEach((g, i) => {
      if (!members.get(g.id)) issue(['groups', i], `group ${g.id} has no technique`)
    })
    if (new Set(t.techniques.map((x) => x.id)).size !== t.techniques.length) issue(['techniques'], 'repeated id')
    for (const set of ['families', 'makers'] as const) {
      const cols = t.model_columns[set]
      if (new Set(cols.map((c) => c.key)).size !== cols.length) issue(['model_columns', set], 'repeated key')
    }
  })
export type Techniques = z.infer<typeof TechniquesSchema>

// --- techs/<k>.json --------------------------------------------------------------------------------

/** `techs/<k>.json` as written: `ids` and `t` are parallel arrays of length `n`, in the order of
 *  docs/<k>.json. Per document `t` is a flat list of triples `[technique index, packed strengths,
 *  quote_unverified 0|1]`; the index is into techniques.json `techniques`, the packed strengths hold the
 *  strength of TECH_ROLES[i] as decimal digit i (units first). Group-node rows are not in this file. */
export const TechsChunkWireSchema = z
  .object({
    format: z.literal('techs-1'),
    chunk: idx(),
    chunks: int().positive(),
    n: count(),
    techniques: int().positive(),
    ids: z.array(z.string()),
    t: z.array(z.array(idx())),
  })
  .strict()
  .superRefine((w, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message })
    if (w.ids.length !== w.n) issue(['ids'], `length ${w.ids.length}, n is ${w.n}`)
    if (w.t.length !== w.n) issue(['t'], `length ${w.t.length}, n is ${w.n}`)
    w.t.forEach((flat, row) => {
      if (flat.length % 3 !== 0) issue(['t', row], 'length not a multiple of 3')
      for (let j = 0; j + 2 < flat.length; j += 3) {
        if (flat[j] >= w.techniques) issue(['t', row], `technique index ${flat[j]} out of range`)
        if (!validTechPacked(flat[j + 1])) issue(['t', row], `packed strengths ${flat[j + 1]} invalid`)
        if (flat[j + 2] > 1) issue(['t', row], `quote_unverified bit ${flat[j + 2]}`)
      }
    })
  })
export type TechsChunkWire = z.infer<typeof TechsChunkWireSchema>

const MAX_TECH_PACKED = 10 ** TECH_ROLES.length
const validTechPackedCache = new Set<number>()

/** Every digit 0..4, the units digit (mentioned) at least 1: a technique row always has a mention. */
function validTechPacked(packed: number): boolean {
  if (validTechPackedCache.has(packed)) return true
  if (!Number.isSafeInteger(packed) || packed <= 0 || packed >= MAX_TECH_PACKED) return false
  if (packed % 10 < 1) return false
  for (let x = packed; x > 0; x = Math.floor(x / 10)) if (x % 10 > 4) return false
  validTechPackedCache.add(packed)
  return true
}

const TECHS_WIRE_KEYS = ['format', 'chunk', 'chunks', 'n', 'techniques', 'ids', 't'] as const
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

/** Strict single-pass validator equivalent to `TechsChunkWireSchema`, used on the hot `loadTechRows()` path. */
export function parseTechsChunkWire(
  raw: unknown,
): { ok: true; data: TechsChunkWire } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '<root> Expected object' }
  }
  const obj = raw as Record<string, unknown>
  for (const k of TECHS_WIRE_KEYS) {
    if (!hasOwn(obj, k)) return { ok: false, error: `${k} Required` }
  }
  if (Object.keys(obj).length !== TECHS_WIRE_KEYS.length) {
    for (const k of Object.keys(obj)) {
      if (!(TECHS_WIRE_KEYS as readonly string[]).includes(k)) {
        return { ok: false, error: `<root> Unrecognized key(s) in object: '${k}'` }
      }
    }
  }
  if (obj.format !== 'techs-1') return { ok: false, error: "format Invalid literal value, expected 'techs-1'" }
  if (!isNonNegInt(obj.chunk)) return { ok: false, error: 'chunk Expected non-negative integer' }
  if (!isPosInt(obj.chunks)) return { ok: false, error: 'chunks Expected positive integer' }
  if (!isNonNegInt(obj.n)) return { ok: false, error: 'n Expected non-negative integer' }
  if (!isPosInt(obj.techniques)) return { ok: false, error: 'techniques Expected positive integer' }

  const n = obj.n
  const techniques = obj.techniques
  const ids = obj.ids
  const t = obj.t
  if (!Array.isArray(ids)) return { ok: false, error: 'ids Expected array' }
  if (ids.length !== n) return { ok: false, error: `ids length ${ids.length}, n is ${n}` }
  if (!Array.isArray(t)) return { ok: false, error: 't Expected array' }
  if (t.length !== n) return { ok: false, error: `t length ${t.length}, n is ${n}` }

  for (let i = 0; i < n; i++) {
    if (typeof ids[i] !== 'string') return { ok: false, error: `ids.${i} Expected string` }
    const flat = t[i]
    if (!Array.isArray(flat)) return { ok: false, error: `t.${i} Expected array` }
    if (flat.length % 3 !== 0) return { ok: false, error: `t.${i} length not a multiple of 3` }
    for (let j = 0; j < flat.length; j += 3) {
      const idxVal = flat[j]
      const packed = flat[j + 1]
      const bit = flat[j + 2]
      if (!isNonNegInt(idxVal)) return { ok: false, error: `t.${i}.${j} Expected non-negative integer` }
      if (idxVal >= techniques) return { ok: false, error: `t.${i} technique index ${idxVal} out of range` }
      if (!isNonNegInt(packed) || !validTechPacked(packed)) {
        return { ok: false, error: `t.${i} packed strengths ${String(packed)} invalid` }
      }
      if (bit !== 0 && bit !== 1) return { ok: false, error: `t.${i} quote_unverified bit ${String(bit)}` }
    }
  }

  return { ok: true, data: obj as TechsChunkWire }
}

/** Packed strengths -> {role -> strength}, nonzero only. */
export function unpackTechStrengths(packed: number): Partial<Record<TechRole, number>> {
  const out: Partial<Record<TechRole, number>> = {}
  let x = packed
  for (let i = 0; x > 0 && i < TECH_ROLES.length; i++) {
    const s = x % 10
    if (s > 0) out[TECH_ROLES[i]] = s
    x = Math.floor(x / 10)
  }
  return out
}

/** {role -> strength} -> packed strengths (the export's encoding; for tests). */
export function packTechStrengths(roles: Partial<Record<TechRole, number>>): number {
  return TECH_ROLES.reduce((acc, role, i) => acc + (roles[role] ?? 0) * 10 ** i, 0)
}

/** One technique row of one document, as the fold consumes it: the technique's index into
 *  techniques.json `techniques`, the two strengths the view's rules read, and the row flag. */
export interface TechRow {
  t: number
  mentioned: number
  used: number
  /** the row carries the flag quote_unverified (no quote of the row was found in the converted text) */
  unverified: boolean
}

/** Per document (same order as `loadDocs()`): its technique rows; [] when none. */
export type DocTechRows = TechRow[]

const USED_DIGIT = 10 ** TECH_ROLES.indexOf('used')

/** One parsed chunk -> `{ids, rows}` in file order. */
export function decodeTechsChunk(w: TechsChunkWire): { ids: string[]; rows: DocTechRows[] } {
  const rows: DocTechRows[] = new Array(w.n)
  for (let i = 0; i < w.n; i++) {
    const flat = w.t[i]
    const len = flat.length
    if (len === 0) {
      rows[i] = []
      continue
    }
    const out: TechRow[] = new Array(len / 3)
    for (let j = 0, k = 0; j < len; j += 3, k++) {
      const packed = flat[j + 1]
      out[k] = {
        t: flat[j],
        mentioned: packed % 10,
        used: Math.floor(packed / USED_DIGIT) % 10,
        unverified: flat[j + 2] === 1,
      }
    }
    rows[i] = out
  }
  return { ids: w.ids, rows }
}

// --- tdoc/<bucket>.json ----------------------------------------------------------------------------

export const TechQuoteSchema = z.object({ text: z.string(), anchored: z.boolean() }).strict()
export type TechQuote = z.infer<typeof TechQuoteSchema>

export const TechDetailRowSchema = z
  .object({
    slug: z.string(),
    /** `technique`, or `group`: a group node of the taxonomy, a generic mention of a field */
    node: z.enum(['technique', 'group']),
    /** nonzero strengths by role name */
    roles: z.record(z.enum(TECH_ROLES), int().min(1).max(4)),
    quotes: z.array(TechQuoteSchema),
    flags: z.array(z.string()),
    note: z.string().optional(),
  })
  .strict()
export type TechDetailRow = z.infer<typeof TechDetailRowSchema>

export const TechDetailSchema = z
  .object({
    status: z.string(),
    error_class: z.string().nullable(),
    annotator: z.string().nullable(),
    provenance: z.string(),
    doc_kind: z.string().nullable(),
    taxonomy_version: z.string().nullable(),
    flags: z.array(z.string()).nullable(),
    /** null when the annotation has no answer (failed_permanent) */
    techniques: z.array(TechDetailRowSchema).nullable(),
  })
  .strict()
export type TechDetail = z.infer<typeof TechDetailSchema>

export const TechDocBucketSchema = z.record(TechDetailSchema)
export type TechDocBucket = z.infer<typeof TechDocBucketSchema>
