// nodeLabel's docstring promised disambiguation the function did not do (wave-1 review finding).
// These tests run against the real catalogue in the committed fixture (models 1.1.0, all 1,877
// entries), where 89 display names are carried by more than one node — nearly all of them a family
// and its flagship model.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CoreSchema } from '../src/contracts'
import { ancestry, buildVocabIndex, nodeLabel, subtree } from '../src/vocab'

const FIXTURE = join(__dirname, '..', '..', 'export', 'fixture')
const core = CoreSchema.parse(JSON.parse(readFileSync(join(FIXTURE, 'core.json'), 'utf-8')))
const vocab = buildVocabIndex(core)

describe('nodeLabel', () => {
  it('disambiguates a real collision from the fixture', () => {
    // `clip` (family) and `clip-2021` (model) are both named "CLIP" in the catalogue.
    expect(vocab.byId.get('clip')?.name).toBe('CLIP')
    expect(vocab.byId.get('clip-2021')?.name).toBe('CLIP')
    expect(nodeLabel(vocab, 'clip')).toBe('CLIP (family)')
    expect(nodeLabel(vocab, 'clip-2021')).toBe('CLIP (model)')
  })

  it('does the same for the other family/flagship pairs', () => {
    expect(nodeLabel(vocab, 'palm')).toBe('PaLM (family)')
    expect(nodeLabel(vocab, 'palm-1')).toBe('PaLM (model)')
    expect(nodeLabel(vocab, 't5')).toBe('T5 (family)')
    expect(nodeLabel(vocab, 't5-2019')).toBe('T5 (model)')
  })

  it('leaves unique names untouched', () => {
    expect(nodeLabel(vocab, 'gpt-4')).toBe(vocab.byId.get('gpt-4')?.name)
    expect(nodeLabel(vocab, 'llama-2')).toBe('Llama 2')
  })

  it('makes every label unique across the whole vocabulary', () => {
    // The strong form of the promise: two rows of a matrix, or two rows of a roles table, can never
    // read identically.
    const labels = [...vocab.byId.keys()].map((id) => nodeLabel(vocab, id))
    const dupes = labels.filter((l, i) => labels.indexOf(l) !== i)
    expect(dupes).toEqual([])
  })

  it('qualifies groups by their level, which is more informative than "group"', () => {
    const groups = [...vocab.byId.values()].filter((n) => n.kind === 'group' && n.level)
    const collidingGroup = groups.find((g) => nodeLabel(vocab, g.id) !== g.name)
    if (collidingGroup) {
      expect(nodeLabel(vocab, collidingGroup.id)).toBe(
        `${collidingGroup.name} (${collidingGroup.level})`,
      )
    }
    // The vocabulary has at least the three group levels the qualifier draws on.
    expect(new Set(groups.map((g) => g.level))).toEqual(new Set(['generation', 'series', 'line']))
  })

  it('falls back to the raw id for a node the vocabulary does not have', () => {
    expect(nodeLabel(vocab, 'not-a-node')).toBe('not-a-node')
  })

  it('the fixture really does contain the collisions this guards', () => {
    const counts = new Map<string, number>()
    for (const n of vocab.byId.values()) counts.set(n.name, (counts.get(n.name) ?? 0) + 1)
    const colliding = [...counts.values()].filter((c) => c > 1)
    // 77 in the vocabulary 0.4 this test was written against; 89 in models catalogue 1.1.0.
    expect(core.release.taxonomies.models).toBe('1.1.0')
    expect(colliding.length).toBe(89)
  })
})

describe('subtree / ancestry', () => {
  it('closes over descendants', () => {
    const sub = subtree(vocab, 'llama-2')
    expect(sub).toEqual(new Set(['llama-2', 'llama-2-7b', 'llama-2-13b', 'llama-2-70b']))
  })

  it('walks up to the root', () => {
    expect(ancestry(vocab, 'llama-2-7b').map((n) => n.id)).toEqual(['llama', 'llama-2', 'llama-2-7b'])
  })
})
