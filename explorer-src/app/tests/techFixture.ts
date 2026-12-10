// The #/techniques files of the committed fixture (export/fixture/techniques.json, techs/<k>.json,
// tdoc/<bucket>.json) loaded the way techApi.ts loads them. Shared by the technique test files; not a
// test file itself.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TechDocBucketSchema, TechniquesSchema, TechsChunkWireSchema, decodeTechsChunk } from '../src/techContracts'
import type { DocTechRows, TechDetail } from '../src/techContracts'
import { bucketOf } from '../src/shard'
import { FIXTURE, docs } from './fixture'

const readJson = (rel: string): unknown => JSON.parse(readFileSync(join(FIXTURE, rel), 'utf-8'))

export const techniques = TechniquesSchema.parse(readJson('techniques.json'))

const chunks = Array.from({ length: techniques.shards.techs }, (_, k) =>
  decodeTechsChunk(TechsChunkWireSchema.parse(readJson(`techs/${k}.json`))),
)
export const techIds: string[] = chunks.flatMap((c) => c.ids)
/** Aligned with `docs` of ./fixture (index i is docs[i]); the tests check that. */
export const techRows: DocTechRows[] = chunks.flatMap((c) => c.rows)

export function techDetail(id: string): TechDetail {
  const bucket = TechDocBucketSchema.parse(readJson(`tdoc/${bucketOf(id, techniques.shards.tdoc)}.json`))
  const d = bucket[id]
  if (!d) throw new Error(`fixture technique bucket has no document ${id}`)
  return d
}

/** The grouping file the fixture names (`export/<techniques.grouping.file>`), read independently of the
 *  export: its version, the family and group ids in file order, and the assigned technique ids. Read line
 *  by line (flat YAML of a fixed shape, as in scripts/check-pages.mjs). A fixture exported from another
 *  grouping file than the one the repository ships fails here. */
export function groupingFile(): { version: string; families: string[]; groups: string[]; assigned: string[] } {
  const text = readFileSync(join(FIXTURE, '..', techniques.grouping.file), 'utf-8')
  const out = { version: '', families: [] as string[], groups: [] as string[], assigned: [] as string[] }
  let section = ''
  for (const line of text.split('\n')) {
    const top = /^([a-z_]+):\s*(.*)$/.exec(line)
    if (top) {
      section = top[1]
      if (section === 'version') out.version = top[2].trim()
      continue
    }
    const id = /^- id:\s*(\S+)/.exec(line)
    if (id && (section === 'families' || section === 'groups')) out[section].push(id[1])
    const a = /^ {2}([^:\s]+):\s*\S+\s*$/.exec(line)
    if (a && section === 'assignments') out.assigned.push(a[1])
  }
  return out
}

export { docs }
