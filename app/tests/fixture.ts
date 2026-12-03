// The committed fixture (export/fixture/, written by `export/export.py --fixture` from the public
// release) loaded the way the app loads it: every file through its schema, the document chunks
// decoded into the in-memory rows. Shared by the test files that run views and folds against real
// export output; not a test file itself (vitest collects `*.test.ts` only).

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AuthorBucketSchema,
  CoreSchema,
  DocBucketSchema,
  DocRowSchema,
  DocsChunkWireSchema,
  VerifySchema,
  decodeDocsChunk,
} from '../src/contracts'
import type { DocDetail, DocRow } from '../src/contracts'
import { bucketOf } from '../src/shard'

export const FIXTURE = join(__dirname, '..', '..', 'export', 'fixture')
const readJson = (rel: string): unknown => JSON.parse(readFileSync(join(FIXTURE, rel), 'utf-8'))

export const core = CoreSchema.parse(readJson('core.json'))
export const verify = VerifySchema.parse(readJson('verify.json'))

/** Every document row of the fixture, in doc_id order, each checked against the in-memory schema. */
export const docs: DocRow[] = Array.from({ length: core.shards.docs }, (_, k) =>
  decodeDocsChunk(DocsChunkWireSchema.parse(readJson(`docs/${k}.json`))),
)
  .flat()
  .map((row) => DocRowSchema.parse(row) as DocRow)

const byId = new Map(docs.map((d) => [d.id, d]))

/** One fixture row by id; throws when the fixture lacks it, so a test cannot pass on `undefined`. */
export function row(id: string): DocRow {
  const d = byId.get(id)
  if (!d) throw new Error(`fixture has no document ${id}`)
  return d
}

/** One fixture document's detail, read from its bucket as `api.loadDoc` does. */
export function detail(id: string): DocDetail {
  const bucket = DocBucketSchema.parse(readJson(`doc/${bucketOf(id, core.shards.detail)}.json`))
  const d = bucket[id]
  if (!d) throw new Error(`fixture bucket has no document ${id}`)
  return d
}

/** The document ids of one author name, read from its bucket as `api.loadAuthorDocs` does. */
export function authorDocs(name: string): string[] {
  const bucket = AuthorBucketSchema.parse(readJson(`authors/${bucketOf(name, core.shards.authors)}.json`))
  return bucket[name] ?? []
}

/** A hand-built row for the cases the fixture does not carry; every field defaults to "nothing". */
export function synthRow(over: Partial<DocRow>): DocRow {
  return { id: 'sxxxxxxxxxxxx', t: '', a: [], an: 0, d: null, ty: null, dk: null, ch: null, oc: [], oa: [], r: {}, fl: 0, ...over }
}
