// Shared "models" summary — organisation and person pages both want the same thing: given a set of
// documents already scoped to one entity, which catalogue models those documents name, with the
// number of documents naming each. Factored out here rather than duplicated.
//
// Built on rollup.ts, not a reimplementation of it: the row axis is `docNodeRoles` per doc (catalogue
// rows only, the counting rule of every aggregate) and the doc count comes from `countReducer`. The
// list carries no role: a role belongs to one document's reading of one model, and badging the
// strongest one found in any document would read as a claim about what the organisation (or the
// person) did with the model.

import { useMemo } from 'react'
import { KindChip } from './DocList'
import type { DocRow } from './contracts'
import { aggregateCells, countReducer, docNodeRoles } from './rollup'
import type { VocabIndex } from './vocab'
import { nodeLabel } from './vocab'
import './nodetouch.css'

const ONE_COLUMN = ['all'] as const
const colKey = () => ONE_COLUMN

export interface NodeTouch {
  node: string
  docs: number
}

/** One row per catalogue node any of `docs` gives a role at strength 1 or more, sorted by document
 *  count (most first), then by label. Pure and synchronous — `docs` is already in memory. */
export function nodeTouches(docs: readonly DocRow[], vocab: VocabIndex, includeVariants = false): NodeTouch[] {
  const rowKey = (d: DocRow) => [...docNodeRoles(d, { includeVariants }).keys()]
  const counts = aggregateCells(docs, rowKey, colKey, countReducer)
  const out: NodeTouch[] = counts.rowKeys.map((node) => ({ node, docs: counts.get(node, 'all')?.docs ?? 0 }))
  const label = (id: string) => nodeLabel(vocab, id)
  out.sort((a, b) => b.docs - a.docs || label(a.node).localeCompare(label(b.node)) || a.node.localeCompare(b.node))
  return out
}

export function NodeTouchSummary({
  docs,
  vocab,
  subject,
  limit = 20,
  title = 'Models',
}: {
  docs: readonly DocRow[]
  vocab: VocabIndex
  /** whose page it is, for the caption */
  subject: 'organisation' | 'person'
  limit?: number
  title?: string
}) {
  const touches = useMemo(() => nodeTouches(docs, vocab), [docs, vocab])
  const shown = touches.slice(0, limit)

  return (
    <section className="nodetouch">
      <h2>
        {title} <span className="muted">({touches.length.toLocaleString()})</span>
      </h2>
      <p className="muted sub">
        The models named in the documents listed below, with the number of documents naming each. It
        says what the documents are about, not what the {subject} built or did.
      </p>
      {shown.length === 0 ? (
        <p className="muted">None of these documents gives a catalogue model a role.</p>
      ) : (
        <ul className="touchlist">
          {shown.map((t) => (
            <li key={t.node} data-touch-node={t.node} data-touch-docs={t.docs}>
              <a href={`#/model/${encodeURIComponent(t.node)}`}>{nodeLabel(vocab, t.node)}</a>
              <KindChip vocab={vocab} id={t.node} small />
              <span className="muted touchcount">
                {t.docs.toLocaleString()} document{t.docs === 1 ? '' : 's'}
              </span>
            </li>
          ))}
          {touches.length > shown.length ? (
            <li className="muted more">+{touches.length - shown.length} more models, not shown</li>
          ) : null}
        </ul>
      )}
    </section>
  )
}
