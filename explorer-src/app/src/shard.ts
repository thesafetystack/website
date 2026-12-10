// Bucket function shared with export/export.py (`fnv1a32`, `bucket_of`): FNV-1a 32-bit over the UTF-8
// bytes of the key, modulo the bucket count, as lowercase hex padded to the width of `count - 1`.
// `doc/<bucket>.json` is keyed by doc_id, `authors/<bucket>.json` by the exact author name; the bucket
// counts come from core.json `shards`. Both sides test the same vectors, so a drift is red, not a
// silent miss on every lookup.

const encoder = new TextEncoder()

export function fnv1a32(key: string): number {
  let h = 0x811c9dc5
  for (const byte of encoder.encode(key)) {
    h ^= byte
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function bucketOf(key: string, count: number): string {
  if (!Number.isInteger(count) || count < 1) throw new RangeError(`bucket count ${count}`)
  const width = (count - 1).toString(16).length
  return (fnv1a32(key) % count).toString(16).padStart(width, '0')
}
