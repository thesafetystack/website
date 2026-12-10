import { describe, expect, it } from 'vitest'
import { decodeMatrixInitial, decodeTechInitial, encodeMatrixInitial, encodeTechInitial } from '../src/initialSnapshots'
import { buildAggregate, nodeStats } from '../src/matrix'
import { techFold } from '../src/techniques'
import { yearBounds } from '../src/yearFilter'
import { buildVocabIndex } from '../src/vocab'
import { core, docs } from './fixture'
import { techRows, techniques } from './techFixture'

const vocab = buildVocabIndex(core)

describe('initialSnapshots', () => {
  it('matrix-initial round-trips exact stats, bounds, and every cell across all three axes', () => {
    const wire = JSON.parse(JSON.stringify(encodeMatrixInitial(core, docs, vocab)))
    const decoded = decodeMatrixInitial(wire, core)
    expect(decoded).not.toBeNull()
    expect(decoded!.bounds).toEqual(yearBounds(docs))

    const expectedStats = nodeStats(docs, vocab)
    expect([...decoded!.stats.entries()].sort()).toEqual([...expectedStats.entries()].sort())

    for (const axis of ['roles', 'doctypes', 'orgs'] as const) {
      const expected = buildAggregate(docs, vocab, axis, core)
      const got = decoded!.agg[axis]
      expect([...got.cells.keys()].sort()).toEqual([...expected.cells.keys()].sort())
      for (const [rowKey, row] of expected.cells) {
        for (const [colKey, cell] of row) {
          expect(got.get(rowKey, colKey), `${axis} ${rowKey}×${colKey}`).toEqual(cell)
        }
      }
    }
  })

  it('rejects a matrix-initial snapshot from a different release or doc count', () => {
    const wire = encodeMatrixInitial(core, docs, vocab)
    expect(decodeMatrixInitial({ ...wire, release: 'release-1999-01-01' }, core)).toBeNull()
    expect(decodeMatrixInitial({ ...wire, docs: wire.docs + 1 }, core)).toBeNull()
    expect(decodeMatrixInitial({ ...wire, format: 'matrix-initial-2' }, core)).toBeNull()
  })

  it('tech-initial round-trips exact cells, row totals, and col totals across all four folds', () => {
    const wire = JSON.parse(JSON.stringify(encodeTechInitial(core, docs, techRows, techniques, vocab)))
    const decoded = decodeTechInitial(wire, core, techniques)
    expect(decoded).not.toBeNull()
    expect(decoded!.bounds).toEqual(yearBounds(docs))

    for (const set of ['families', 'makers'] as const) {
      for (const rule of ['any', 'used'] as const) {
        const expected = techFold(core, vocab, docs, techRows, techniques, set, rule)
        const got = decoded!.folds[`${set}|${rule}`]
        expect(got.docsWithTechnique).toBe(expected.docsWithTechnique)
        expect(Array.from(got.rowTotals)).toEqual(Array.from(expected.rowTotals))
        expect(Array.from(got.colTotals)).toEqual(Array.from(expected.colTotals))
        expect(Array.from(got.cells)).toEqual(Array.from(expected.cells))
      }
    }
  })

  it('rejects a tech-initial snapshot from a different release or taxonomy', () => {
    const wire = encodeTechInitial(core, docs, techRows, techniques, vocab)
    expect(decodeTechInitial({ ...wire, release: 'release-1999-01-01' }, core, techniques)).toBeNull()
    expect(decodeTechInitial({ ...wire, keys: wire.keys.slice(1) }, core, techniques)).toBeNull()
  })
})
