import { readFileSync } from 'node:fs'
import { gunzipSync, gzipSync } from 'node:zlib'

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { unzip } from '../src/unzip.ts'
import * as wasm from '../src/wasm/bgzf-wasm-inlined.js'

// Handing a non-bgzf input to wasm copies the whole thing into the wasm heap
// before the header check rejects it — and that heap never shrinks. Consumers
// call unzip() on arbitrary .gz files, so a plain gzip must never get there.
test('plain gzip input never reaches wasm', async () => {
  const spy = vi.spyOn(wasm, 'decompressAll')
  const text = 'a plain gzip file, not bgzf\n'.repeat(1000)
  const plain = new Uint8Array(gzipSync(Buffer.from(text)))

  const out = await unzip(plain)
  expect(new TextDecoder().decode(out)).toBe(text)
  expect(spy).not.toHaveBeenCalled()
  spy.mockRestore()
})

test('bgzf input still goes through wasm', async () => {
  const spy = vi.spyOn(wasm, 'decompressAll')
  const bgzf = new Uint8Array(
    readFileSync(require.resolve('./data/bgzip-1.txt.gz')),
  )

  await unzip(bgzf)
  expect(spy).toHaveBeenCalled()
  spy.mockRestore()
})

test('non-gzip input is rejected without touching wasm', async () => {
  const spy = vi.spyOn(wasm, 'decompressAll')
  await expect(unzip(new Uint8Array([1, 2, 3, 4, 5]))).rejects.toThrow(
    /not a valid bgzf or gzip block/,
  )
  expect(spy).not.toHaveBeenCalled()
  spy.mockRestore()
})

test('empty input decompresses to empty rather than throwing', async () => {
  expect(await unzip(new Uint8Array(0))).toEqual(new Uint8Array(0))
})

// gzip allows several members back to back, and gunzip decodes them as one;
// DecompressionStream rejects the second, and pako's ungzip stops after the
// first
test('decodes every member of a multi-member gzip', async () => {
  const parts = ['first member\n', 'second\n', 'x'.repeat(100_000)]
  const gz = new Uint8Array(
    Buffer.concat(parts.map(p => gzipSync(Buffer.from(p)))),
  )
  expect(new TextDecoder().decode(await unzip(gz))).toBe(parts.join(''))
})

// `cat a.vcf.gz b.gz` where only the first came from bgzip. Both sides of the
// inflate cap, since each takes its own path through wasm
test.each([
  ['one wasm call', './data/bgzip-1.txt.gz'],
  ['several wasm calls', './data/shortreads_300x.bam'],
])('decodes a plain gzip member after BGZF blocks, %s', async (_, file) => {
  const bgzf = readFileSync(require.resolve(file))
  const gz = Buffer.concat([bgzf, gzipSync(Buffer.from('plain\n'))])
  const out = Buffer.from(await unzip(new Uint8Array(gz)))
  expect(out.equals(gunzipSync(gz))).toBe(true)
})

// a reader that wants a file's first bytes passes a prefix of the file, which
// can end anywhere in a plain member
describe('a plain member after BGZF blocks', () => {
  const bgzf = readFileSync(require.resolve('./data/gff3_with_syncs.gff3.gz'))
  const text = gunzipSync(bgzf).toString()
  async function unzipAfterBgzf(...rest: Uint8Array[]) {
    const out = await unzip(new Uint8Array(Buffer.concat([bgzf, ...rest])))
    return new TextDecoder().decode(out)
  }

  test('is ignored when cut at any byte', async () => {
    const plain = gzipSync(Buffer.from('plain\n'))
    for (let n = 1; n < plain.length; n++) {
      expect(await unzipAfterBgzf(plain.subarray(0, n)), `${n}`).toBe(text)
    }
    expect(await unzipAfterBgzf(plain)).toBe(`${text}plain\n`)
  })

  test('is ignored when it only looks like gzip', async () => {
    const noise = Buffer.alloc(100, 7)
    noise.set([0x1f, 0x8b])
    expect(await unzipAfterBgzf(noise)).toBe(text)
  })

  test('keeps the whole members before a cut one', async () => {
    const plain = gzipSync(Buffer.from('plain\n'))
    expect(await unzipAfterBgzf(plain, plain.subarray(0, 15))).toBe(
      `${text}plain\n`,
    )
  })

  // the same flags byte as a BGZF block, with another subfield than BC
  test('is decoded when its header has a foreign extra field', async () => {
    const plain = gzipSync(Buffer.from('plain\n'))
    const extra = Buffer.concat([
      plain.subarray(0, 3),
      Buffer.from([4]),
      plain.subarray(4, 10),
      Buffer.from([6, 0, 0x41, 0x42, 2, 0, 1, 2]),
      plain.subarray(10),
    ])
    expect(gunzipSync(extra).toString()).toBe('plain\n')
    expect(await unzipAfterBgzf(extra)).toBe(`${text}plain\n`)
  })
})

test('BGZF cut inside a later block still gives the blocks before it', async () => {
  const bgzf = readFileSync(require.resolve('./data/bgzip-1.txt.gz'))
  const firstBlock = bgzf.readUInt16LE(16) + 1
  const whole = await unzip(new Uint8Array(bgzf.subarray(0, firstBlock)))
  for (const extra of [1, 2, 4, 20, 100]) {
    const cut = new Uint8Array(bgzf.subarray(0, firstBlock + extra))
    expect(await unzip(cut)).toEqual(whole)
  }
})

test('ignores trailing bytes that open no further member', async () => {
  const gz = new Uint8Array([...gzipSync(Buffer.from('data\n')), 0, 0, 0, 0])
  expect(new TextDecoder().decode(await unzip(gz))).toBe('data\n')
})

test('decodes a multi-member gzip without DecompressionStream', async () => {
  vi.stubGlobal('DecompressionStream', undefined)
  try {
    const gz = new Uint8Array(
      Buffer.concat([
        gzipSync(Buffer.from('a\n')),
        gzipSync(Buffer.from('b\n')),
      ]),
    )
    expect(new TextDecoder().decode(await unzip(gz))).toBe('a\nb\n')
  } finally {
    vi.unstubAllGlobals()
  }
})

// A cut-off download or a short server response has to throw
const whole = gzipSync(Buffer.from('x'.repeat(10_000)))
const truncated = {
  'missing its trailer': whole.subarray(0, whole.length - 4),
  'cut mid-stream': whole.subarray(0, 20),
  'cut in its second member': Buffer.concat([whole, whole.subarray(0, 25)]),
  'followed by a lone gzip magic': Buffer.concat([
    whole,
    Buffer.from([0x1f, 0x8b]),
  ]),
  'BGZF, cut inside the first block': readFileSync(
    'test/data/bgzip-1.txt.gz',
  ).subarray(0, 200),
}

describe.each([
  ['with DecompressionStream', false],
  ['without DecompressionStream', true],
])('truncated gzip throws %s', (_, stub) => {
  beforeEach(() => {
    if (stub) {
      vi.stubGlobal('DecompressionStream', undefined)
    }
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  test.each(Object.entries(truncated))('%s', async (_, gz) => {
    await expect(unzip(new Uint8Array(gz))).rejects.toThrow(
      'problem decompressing',
    )
  })
})

test('a bad CRC in a later member throws', async () => {
  const second = gzipSync(Buffer.from('b\n'))
  second[second.length - 8]! ^= 1
  const gz = Buffer.concat([gzipSync(Buffer.from('a\n')), second])
  await expect(unzip(new Uint8Array(gz))).rejects.toThrow(
    'incorrect data check',
  )
})
