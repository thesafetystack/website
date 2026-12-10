// The cell drawer of `#/` — what one (row × column) cell actually contains. Right-hand panel over
// the table: the cell stays visible, the panel explains it.
//
// The documents are re-derived on open (`matrix.cellDocs`, one filter over the memoised folds) rather
// than collected for every cell of the aggregate: 43,826 documents × their rows × their columns is
// millions of ids nobody looks at. Same membership rule as the count, so the list length is the count;
// the drawer says so if they ever differ.

import { useMemo } from 'react'
import { DocList, KindChip, orgNameMap } from './DocList'
import { RoleBadges } from './RoleBadge'
import type { Core, DocRow } from './contracts'
import type { ColumnAxis, MatrixCell } from './matrix'
import { cellDocs, cellSummary } from './matrix'
import type { VocabIndex } from './vocab'
import { nodeLabel } from './vocab'

export function MatrixDrawer({
  core,
  docs,
  docsProgress,
  axis,
  cell,
  rowId,
  colKey,
  colLabel,
  colTitle,
  vocab,
  onClose,
}: {
  core: Core
  docs: readonly DocRow[] | null
  docsProgress?: { loaded: number; total: number } | null
  axis: ColumnAxis
  cell: MatrixCell
  rowId: string
  colKey: string
  colLabel: string
  colTitle: string
  vocab: VocabIndex
  onClose: () => void
}) {
  const rows = useMemo(
    () => (docs ? cellDocs(docs, vocab, axis, core, rowId, colKey) : null),
    [docs, vocab, axis, core, rowId, colKey],
  )
  const orgName = useMemo(() => orgNameMap(core), [core])

  return (
    <aside
      className="mdrawer drawer"
      aria-label="Documents of the selected cell"
      data-drawer=""
      data-row={rowId}
      data-col={colKey}
      data-count={rows ? rows.length : cell.docs}
    >
      <button className="mclose btn outline" type="button" onClick={onClose}>
        Close
      </button>
      <h2>
        <a href={`#/model/${encodeURIComponent(rowId)}`}>{nodeLabel(vocab, rowId)}</a>
        <KindChip vocab={vocab} id={rowId} small />
        <span className="muted"> × </span>
        <span title={colTitle}>{colLabel}</span>
      </h2>
      <div className="msub muted">
        {vocab.children.has(rowId) ? 'whole subtree · ' : ''}
        {cellSummary(cell)}
      </div>
      <div className="mroles">
        <RoleBadges roles={cell.roles} showStrength />
        <span className="muted"> highest strength per role over the cell</span>
      </div>
      {rows === null ? (
        <div className="loading" role="status">
          Loading document list…
          {docsProgress && docsProgress.total > 0 ? ` ${docsProgress.loaded} of ${docsProgress.total} parts` : null}
        </div>
      ) : (
        <>
          {rows.length !== cell.docs ? (
            <div className="warn">
              The cell counts {cell.docs.toLocaleString()} documents but {rows.length.toLocaleString()} were
              found for it.
            </div>
          ) : null}
          <DocList rows={rows} vocab={vocab} orgName={orgName} height="fill" empty="This cell holds no documents." />
        </>
      )}
    </aside>
  )
}
