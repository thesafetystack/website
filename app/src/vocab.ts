// Vocabulary-tree helpers. The vocab arrives as a flat `{node_id: node}` map; every view that
// filters or rolls up by model needs the parent→children edge and subtree closure, so it is built
// once here and memoised by the caller. Wave 2's `/model/:node` subtree rollup uses the same index.

import type { Core, VocabNode } from './contracts'

export interface VocabIndex {
  byId: ReadonlyMap<string, VocabNode>
  children: ReadonlyMap<string, string[]>
  /** node ids sorted by name, for the autocomplete list */
  sorted: readonly VocabNode[]
  /** node id → display label, disambiguated where display names collide (see `buildLabels`) */
  labels: ReadonlyMap<string, string>
}

/** Display labels for the whole vocabulary, disambiguating collisions.
 *
 *  The models catalogue 1.1.0 has 89 names carried by more than one node, nearly every one a
 *  family and its flagship model ("CLIP" the family vs `clip-2021` the model, "PaLM" vs `palm-1`).
 *  Rendering both as "CLIP" makes a docs list, a matrix row and a role table look like duplicate
 *  entries; worse, in a verification tool it hides which of the two the judge actually graded.
 *
 *  The qualifier is the node's `level` when it has one (groups: `generation` / `series` / `line`)
 *  and its `kind` otherwise (`family` / `model`), giving "CLIP (family)" vs "CLIP (model)". If two
 *  colliding nodes share that qualifier too, the id is appended, since the id is the only thing
 *  guaranteed unique. Non-colliding names are returned untouched — the vast majority of labels. */
function buildLabels(nodes: Iterable<VocabNode>): Map<string, string> {
  const byName = new Map<string, VocabNode[]>()
  for (const node of nodes) {
    const peers = byName.get(node.name)
    if (peers) peers.push(node)
    else byName.set(node.name, [node])
  }
  const labels = new Map<string, string>()
  for (const [name, peers] of byName) {
    if (peers.length === 1) {
      labels.set(peers[0].id, name)
      continue
    }
    const qualified = peers.map((n) => [n, `${name} (${n.level ?? n.kind})`] as const)
    const qualCounts = new Map<string, number>()
    for (const [, label] of qualified) qualCounts.set(label, (qualCounts.get(label) ?? 0) + 1)
    for (const [node, label] of qualified) {
      labels.set(node.id, (qualCounts.get(label) ?? 0) > 1 ? `${label} ${node.id}` : label)
    }
  }
  return labels
}

export function buildVocabIndex(core: Core): VocabIndex {
  const byId = new Map<string, VocabNode>(Object.entries(core.vocab))
  const children = new Map<string, string[]>()
  for (const node of byId.values()) {
    if (!node.parent) continue
    const kids = children.get(node.parent)
    if (kids) kids.push(node.id)
    else children.set(node.parent, [node.id])
  }
  const sorted = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
  return { byId, children, sorted, labels: buildLabels(byId.values()) }
}

/** The node plus every descendant. Filtering by a family means "this family or anything under it"
 *  (DESIGN §3: pages are node-generic with subtree rollup). */
export function subtree(idx: VocabIndex, root: string): Set<string> {
  const out = new Set<string>()
  const stack = [root]
  while (stack.length) {
    const id = stack.pop() as string
    if (out.has(id)) continue
    out.add(id)
    const kids = idx.children.get(id)
    if (kids) stack.push(...kids)
  }
  return out
}

/** Display label: the node's name, qualified when another node shares it (families and their
 *  flagship model routinely do — 89 such names in catalogue 1.1.0). Falls back to the raw id for a node
 *  the vocabulary does not contain, which is itself worth seeing on screen. */
export function nodeLabel(idx: VocabIndex, id: string): string {
  return idx.labels.get(id) ?? idx.byId.get(id)?.name ?? id
}

/** Root-to-node path, for breadcrumb-ish context on a badge tooltip. */
export function ancestry(idx: VocabIndex, id: string): VocabNode[] {
  const path: VocabNode[] = []
  let cur = idx.byId.get(id)
  const seen = new Set<string>()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    path.unshift(cur)
    cur = cur.parent ? idx.byId.get(cur.parent) : undefined
  }
  return path
}
