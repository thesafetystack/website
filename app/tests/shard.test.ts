// The bucket function must agree with export/export.py byte for byte: a drift sends every document
// and person lookup to a bucket that does not hold it. The first three vectors are the FNV-1a
// reference values (also checked by export.py at start-up); the rest were computed with export.py's
// `fnv1a32` / `bucket_of`, including a key with non-ASCII characters, where a UTF-16 implementation
// would differ.

import { describe, expect, it } from 'vitest'
import { bucketOf, fnv1a32 } from '../src/shard'

describe('fnv1a32', () => {
  it('matches the reference vectors', () => {
    expect(fnv1a32('').toString(16)).toBe('811c9dc5')
    expect(fnv1a32('a').toString(16)).toBe('e40c292c')
    expect(fnv1a32('foobar').toString(16)).toBe('bf9cf968')
  })

  it('hashes UTF-8 bytes, as export.py does', () => {
    expect(fnv1a32('naïve 模型').toString(16)).toBe('59d1232e')
    expect(fnv1a32('s0156s3wvbxtc').toString(16).padStart(8, '0')).toBe('088e683a')
  })

  it('stays an unsigned 32-bit integer', () => {
    for (const key of ['', 'a', 'foobar', 'naïve 模型', 'x'.repeat(1000)]) {
      const h = fnv1a32(key)
      expect(Number.isInteger(h)).toBe(true)
      expect(h).toBeGreaterThanOrEqual(0)
      expect(h).toBeLessThan(2 ** 32)
    }
  })
})

describe('bucketOf', () => {
  it('pads to the width of count - 1, in lowercase hex', () => {
    expect(bucketOf('', 4096)).toBe('dc5')
    expect(bucketOf('', 128)).toBe('45')
    expect(bucketOf('foobar', 16)).toBe('8')
    expect(bucketOf('', 17)).toBe('01')
    expect(bucketOf('a', 1)).toBe('0')
  })

  it('agrees with export.py on the detail and author bucket counts', () => {
    const vectors: [string, string, string][] = [
      ['a', '92c', '2c'],
      ['foobar', '968', '68'],
      ['naïve 模型', '32e', '2e'],
      ['s0156s3wvbxtc', '83a', '3a'],
    ]
    for (const [key, detail, authors] of vectors) {
      expect(bucketOf(key, 4096), key).toBe(detail)
      expect(bucketOf(key, 128), key).toBe(authors)
    }
  })

  it('rejects a bucket count that is not a positive integer', () => {
    expect(() => bucketOf('a', 0)).toThrow(RangeError)
    expect(() => bucketOf('a', 2.5)).toThrow(RangeError)
  })
})
