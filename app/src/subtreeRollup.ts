// What one vocabulary subtree looks like across the corpus — the aggregation behind `#/model/:id`.
//
// Pure and React-free so the numbers on the page can be tested directly (tests/model.test.ts runs
// these against the committed fixture). The generic folds live in rollup.ts and are consumed, not
// reimplemented; what is here is the part specific to "one node and everything under it":
//
//  - roles merged ACROSS the subtree, so a family page answers "what did this doc do with any GPT-4"
//    rather than repeating a row per member node;
//  - the per-child split, computed in one pass rather than one `docsTouchingSubtree` per child;
//  - the timeline model, which is where the date granularities have to be kept honest.
//
// Catalogue rows only, as everywhere an aggregate is computed (`rollup.COUNTING_RULE`): a
// `variant_models` row ("Llama2-7B-chat") is not counted for its base model. Every document reaching
// these functions gives some subtree node a role at strength 1 or more: the rows hold no other kind of
// model signal.

import type { DocRow } from './contracts'
import type { PartialDate } from './partialDate'
import { parsePartialDate, pubPoint, spreadOf } from './partialDate'
import type { Role, RolesMap } from './palette'
import { ROLE_PRECEDENCE, isRole, rolePrecedence } from './palette'
import { docNodeRoles } from './rollup'
import type { VocabIndex } from './vocab'
import { nodeLabel, subtree } from './vocab'

/** Every subtree node this doc gives a role (catalogue rows only). The same predicate
 *  `rollup.docsTouchingSubtree` uses with no options, but returning the nodes rather than a yes/no,
 *  which is what the per-child split needs. */
export function touchedNodes(doc: DocRow, nodes: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (const node of docNodeRoles(doc).keys()) if (nodes.has(node)) out.push(node)
  return out
}

/** Documents that name a derivative (`v`, a variant row) of some subtree node without giving any
 *  subtree node a role of its own: the documents the counting rule leaves out of this subtree. */
export function derivativeOnlyDocs(docs: readonly DocRow[], nodes: ReadonlySet<string>): number {
  let n = 0
  for (const doc of docs) {
    if (!doc.v) continue
    if (!Object.keys(doc.v).some((node) => nodes.has(node))) continue
    if (Object.keys(doc.r).some((node) => nodes.has(node))) continue
    n += 1
  }
  return n
}

/** One doc's roles on the subtree AS A WHOLE: max strength per role over every member node.
 *
 *  Max, not sum, for the reason `rollup.mergeMax` gives — a paper that evaluates four Llama sizes
 *  performed one evaluation of the lineage, not four. Empty when the doc gives no subtree node a role. */
export function subtreeRoles(doc: DocRow, nodes: ReadonlySet<string>): RolesMap {
  const merged: Record<string, number> = {}
  for (const [node, roles] of docNodeRoles(doc)) {
    if (!nodes.has(node)) continue
    for (const [role, strength] of Object.entries(roles)) {
      if (!isRole(role) || strength <= 0) continue
      if (strength > (merged[role] ?? 0)) merged[role] = strength
    }
  }
  return merged
}

export interface RoleDistRow {
  role: Role
  /** docs carrying this role anywhere in the subtree */
  docs: number
  /** docs per strength, index 0 = strength 1 … index 3 = strength 4, at the doc's MAX strength for
   *  this role across the subtree (so the four buckets sum to `docs`) */
  byStrength: [number, number, number, number]
}

export interface RoleDistribution {
  /** all ten roles, in precedence order (palette.ts); a role with no evidence stays as a zero row so
   *  the reader sees the absence rather than a shorter chart */
  rows: RoleDistRow[]
  /** docs with at least one role on the subtree (all of `docs` when they come from
   *  `docsTouchingNodes`) */
  docs: number
}

export function roleDistribution(
  docs: readonly DocRow[],
  nodes: ReadonlySet<string>,
): RoleDistribution {
  const rows = new Map<Role, RoleDistRow>(
    ROLE_PRECEDENCE.map((role) => [role, { role, docs: 0, byStrength: [0, 0, 0, 0] }]),
  )
  let withRoles = 0
  for (const doc of docs) {
    const merged = subtreeRoles(doc, nodes)
    const roles = Object.keys(merged)
    if (roles.length === 0) continue
    withRoles += 1
    for (const role of roles) {
      if (!isRole(role)) continue
      const row = rows.get(role)
      if (!row) continue
      row.docs += 1
      const bucket = Math.max(1, Math.min(4, Math.round(merged[role]))) - 1
      row.byStrength[bucket] += 1
    }
  }
  return { rows: [...rows.values()], docs: withRoles }
}

/** When a branch first appears in the record, and from what.
 *
 *  `lifecycle` is the honest answer — a vocabulary release (or, failing that, announcement) date.
 *  `doc` is the fallback for a branch whose nodes carry no dates at all: the earliest publication
 *  date among the docs that touch it, which is a statement about the CORPUS and not about the
 *  model, and is labelled as such wherever it is drawn. */
export interface BranchDate {
  /** the date string exactly as stored ("2024", "2024-03", "2024-03-11") */
  text: string
  /** decimal year of the first instant it covers — the sort key */
  start: number
  source: 'released' | 'announced' | 'doc'
  /** the node (or doc) the date came from, for the tooltip */
  from: string
}

export interface BranchCount {
  child: string
  label: string
  kind: string
  /** the group level ("line", "series", "generation") when the child is a group, else null */
  level: string | null
  /** docs touching that child or anything under it */
  docs: number
  /** earliest date anywhere in the child's subtree; null when nothing in it is datable */
  date: BranchDate | null
}

/** The earliest lifecycle date in a subtree: `released` where a node has one, `announced` otherwise
 *  — per node, so a released member always outranks an announced one of the same date. */
function earliestLifecycle(vocab: VocabIndex, nodes: Iterable<string>): BranchDate | null {
  let best: BranchDate | null = null
  for (const id of nodes) {
    const node = vocab.byId.get(id)
    if (!node) continue
    const source = node.released ? 'released' : 'announced'
    const parsed = parsePartialDate(node.released ?? node.announced)
    if (!parsed) continue
    if (!best || parsed.start < best.start) {
      best = { text: parsed.text, start: parsed.start, source, from: id }
    }
  }
  return best
}

/** The subtree's evidence split across the node's direct children, in ONE pass.
 *
 *  A doc is counted once per child branch it touches and can count for several — "compares Llama 2
 *  with Llama 3" is evidence about both, and normalising that away would make the children's counts
 *  sum to the parent's while misdescribing every row. Pass the subtree's docs (the result is the
 *  same for the whole corpus, only slower).
 *
 *  ORDER IS CHRONOLOGICAL, not by doc count. A family's children are a lineage — "Claude 2.x, then
 *  Haiku, then Sonnet, then Opus" is the shape a reader is looking for — and ordering them by how
 *  much the corpus happens to talk about each one shuffles that lineage into a popularity list. The
 *  key is the earliest date anywhere in the branch (see `BranchDate`); undated branches sort last,
 *  and ties break on the label so the order is stable. */
export function branchCounts(
  docs: readonly DocRow[],
  vocab: VocabIndex,
  root: string,
): BranchCount[] {
  const kids = vocab.children.get(root) ?? []
  const branchOf = new Map<string, string>()
  const all = new Set<string>()
  const lifecycle = new Map<string, BranchDate | null>()
  for (const kid of kids) {
    const nodes = subtree(vocab, kid)
    for (const node of nodes) {
      branchOf.set(node, kid)
      all.add(node)
    }
    lifecycle.set(kid, earliestLifecycle(vocab, nodes))
  }
  const counts = new Map<string, number>(kids.map((k) => [k, 0]))
  const firstDoc = new Map<string, BranchDate>()
  for (const doc of docs) {
    const hit = new Set<string>()
    for (const node of touchedNodes(doc, all)) {
      const branch = branchOf.get(node)
      if (branch) hit.add(branch)
    }
    const pub = hit.size > 0 ? parsePartialDate(doc.d) : null
    for (const branch of hit) {
      counts.set(branch, (counts.get(branch) ?? 0) + 1)
      const prev = firstDoc.get(branch)
      if (pub && (!prev || pub.start < prev.start)) {
        firstDoc.set(branch, { text: pub.text, start: pub.start, source: 'doc', from: doc.id })
      }
    }
  }
  return kids
    .map((child) => ({
      child,
      label: nodeLabel(vocab, child),
      kind: vocab.byId.get(child)?.kind ?? '?',
      level: vocab.byId.get(child)?.level ?? null,
      docs: counts.get(child) ?? 0,
      date: lifecycle.get(child) ?? firstDoc.get(child) ?? null,
    }))
    .sort(
      (a, b) =>
        (a.date?.start ?? Number.POSITIVE_INFINITY) - (b.date?.start ?? Number.POSITIVE_INFINITY) ||
        a.label.localeCompare(b.label),
    )
}

// --- timeline ------------------------------------------------------------------------------------

export interface TimelineDot {
  id: string
  title: string
  /** the stored date string, shown verbatim in the tooltip */
  text: string
  /** decimal-year x position; for a year-granularity dot this is spread inside its year (see
   *  `yearOnly`), so it is NOT the parsed date and must not be read back as one */
  x: number
  /** the date is year-only (a year-inferred publication date, partialDate.ts) */
  yearOnly: boolean
  /** highest-precedence role over the whole subtree */
  role: Role | null
  strength: number
}

export interface TimelineMarker {
  node: string
  label: string
  kind: 'released' | 'announced'
  date: PartialDate
}

export interface TimelineModel {
  dots: TimelineDot[]
  /** subtree lifecycle dates, earliest first */
  markers: TimelineMarker[]
  /** `[from, to)` in decimal years, snapped out to whole years */
  domain: [number, number]
  /** integer years inside the domain — the gridlines */
  years: number[]
  /** docs with no publication date, omitted from the plot and reported instead */
  undated: number
  /** docs plotted at year granularity (year-inferred dates) */
  yearOnly: number
  /** lifecycle strings the PartialDate parser rejected — 0 today, loud if the vocab format moves */
  unparsedMarkers: number
}

/** Everything the timeline draws, computed once. Returns null when there is nothing datable at all
 *  (a node with no dated docs and no lifecycle dates), which the page renders as a note rather than
 *  an empty axis. */
export function buildTimelineModel(
  docs: readonly DocRow[],
  nodes: ReadonlySet<string>,
  vocab: VocabIndex,
): TimelineModel | null {
  const dots: TimelineDot[] = []
  let undated = 0
  let yearOnly = 0
  for (const doc of docs) {
    const point = pubPoint(doc.d)
    if (!point) {
      undated += 1
      continue
    }
    const merged = subtreeRoles(doc, nodes)
    const role = rolePrecedence(merged)
    if (point.yearOnly) yearOnly += 1
    const [from, to] = point.interval
    dots.push({
      id: doc.id,
      title: doc.t,
      text: point.date.text,
      // A year-granularity dot is spread across its year rather than stacked on 1 January: drawing
      // thousands of year-only dates on one gridline would invent a January spike.
      x: point.yearOnly ? from + spreadOf(doc.id) * (to - from) : from,
      yearOnly: point.yearOnly,
      role,
      strength: role ? (merged[role] ?? 1) : 0,
    })
  }

  const markers: TimelineMarker[] = []
  let unparsedMarkers = 0
  for (const id of nodes) {
    const node = vocab.byId.get(id)
    if (!node) continue
    for (const kind of ['released', 'announced'] as const) {
      const raw = node[kind]
      if (!raw) continue
      const date = parsePartialDate(raw)
      if (!date) {
        unparsedMarkers += 1
        continue
      }
      markers.push({ node: id, label: nodeLabel(vocab, id), kind, date })
    }
  }
  markers.sort((a, b) => a.date.start - b.date.start || a.label.localeCompare(b.label))

  let lo = Number.POSITIVE_INFINITY
  let hi = Number.NEGATIVE_INFINITY
  for (const dot of dots) {
    lo = Math.min(lo, dot.x)
    hi = Math.max(hi, dot.x)
  }
  for (const marker of markers) {
    lo = Math.min(lo, marker.date.start)
    hi = Math.max(hi, marker.date.end)
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null
  const from = Math.floor(lo)
  const to = Math.max(from + 1, Math.ceil(hi))
  const years: number[] = []
  for (let y = from; y <= to; y++) years.push(y)

  return { dots, markers, domain: [from, to], years, undated, yearOnly, unparsedMarkers }
}

/** Which of a set of x positions can carry a text label without overlapping the previous one.
 *
 *  Greedy left to right, in the order given (the caller passes markers sorted by date): a label is
 *  kept when it clears the last kept one by `minGap`. Deterministic, and the dropped markers still
 *  get their tick and their tooltip — the alternative, labelling only the first N, hides whichever
 *  end of the timeline is dense. */
export function pickLabels(xs: readonly number[], minGap: number): boolean[] {
  const keep = new Array<boolean>(xs.length).fill(false)
  let last = Number.NEGATIVE_INFINITY
  for (let i = 0; i < xs.length; i++) {
    if (xs[i] - last < minGap) continue
    keep[i] = true
    last = xs[i]
  }
  return keep
}
