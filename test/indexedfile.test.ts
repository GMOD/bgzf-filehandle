import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { gzipSync } from 'node:zlib'

import { BlobFile, LocalFile } from 'generic-filehandle2'
import { expect, test } from 'vitest'

import { BgzfFilehandle } from '../src/index.ts'

async function testRead(
  basename: string,
  length: number,
  position: number,
  blockConcurrency?: number,
) {
  const f = new BgzfFilehandle({
    blockConcurrency,
    filehandle: new LocalFile(require.resolve(`./data/${basename}.gz`)),
    gziFilehandle: new LocalFile(require.resolve(`./data/${basename}.gz.gzi`)),
  })

  const buf2 = Buffer.allocUnsafe(length)
  const buf = await f.read(length, position)
  const fd = fs.openSync(require.resolve(`./data/${basename}`), 'r')
  fs.readSync(fd, buf2, 0, length, position)
  expect(buf.length).toEqual(buf2.length)
  expect([...buf]).toEqual([...buf2])
}

test.each([0, -1, NaN])(
  'rejects invalid block concurrency %s',
  blockConcurrency => {
    const filehandle = new LocalFile(
      require.resolve('./data/gff3_with_syncs.gff3.gz'),
    )
    const gziFilehandle = new LocalFile(
      require.resolve('./data/gff3_with_syncs.gff3.gz.gzi'),
    )
    expect(
      () => new BgzfFilehandle({ filehandle, gziFilehandle, blockConcurrency }),
    ).toThrow(RangeError)
  },
)

test('can read with a block concurrency of one', async () => {
  await testRead('gff3_with_syncs.gff3', 10, 0, 1)
})

test('a task started as another finishes stays within the concurrency', async () => {
  const { limit } = new BgzfFilehandle({
    filehandle: new LocalFile(
      require.resolve('./data/gff3_with_syncs.gff3.gz'),
    ),
    gziFilehandle: new LocalFile(
      require.resolve('./data/gff3_with_syncs.gff3.gz.gzi'),
    ),
    blockConcurrency: 1,
  })
  let active = 0
  let maxActive = 0
  const task = async () => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise(resolve => {
      setTimeout(resolve, 1)
    })
    active--
  }
  let finish!: () => void
  const running = new Promise<void>(resolve => {
    finish = resolve
  })
  const first = limit(() => running)
  const queued = limit(task)
  const late = running.then(() => limit(task))
  finish()
  await Promise.all([first, queued, late])
  expect(maxActive).toBe(1)
})

// The read of the last indexed block runs on into whatever follows it: here a
// plain gzip member, whole or cut by the end of the read
test.each([
  ['smaller', 10],
  ['larger', 100_000],
])(
  'reads only the indexed blocks before a plain member %s than the over-read',
  async (_, memberLength) => {
    const data = (name: string) =>
      fs.readFileSync(require.resolve(`./data/${name}`))
    const truth = data('T_ko.2bit')
    const f = new BgzfFilehandle({
      filehandle: new BlobFile(
        new Blob([data('T_ko.2bit.gz'), gzipSync(randomBytes(memberLength))]),
      ),
      gziFilehandle: new BlobFile(new Blob([data('T_ko.2bit.gz.gzi')])),
    })
    const tail = truth.subarray(-100)
    for (const length of [100, 200]) {
      const out = await f.read(length, truth.length - 100)
      expect(Buffer.from(out).equals(tail), `length ${length}`).toBe(true)
    }
  },
)

test('can read gff3_with_syncs.gff3.gz 1', async () => {
  await testRead('gff3_with_syncs.gff3', 10, 0)
})
test('can read gff3_with_syncs.gff3.gz 2', async () => {
  await testRead('gff3_with_syncs.gff3', 10, 100)
})
test('can read gff3_with_syncs.gff3.gz 3', async () => {
  await testRead('gff3_with_syncs.gff3', 1000, 100)
})

test('can read gff3_with_syncs.gff3.gz 4', async () => {
  await testRead('gff3_with_syncs.gff3', 2500, 0)
})
test('can read gff3_with_syncs.gff3.gz 5', async () => {
  await testRead('gff3_with_syncs.gff3', 2545, 1)
})
test('can read T_ko.2bit 1', async () => {
  await testRead('T_ko.2bit', 10, 0)
})
test('can read T_ko.2bit 2', async () => {
  await testRead('T_ko.2bit', 10000, 20000)
})
test('can read T_ko.2bit 3', async () => {
  await testRead('T_ko.2bit', 10000, 1)
})
test('can read T_ko.2bit 4', async () => {
  await testRead('T_ko.2bit', 10, 0)
})
test('can read T_ko.2bit 5', async () => {
  await testRead('T_ko.2bit', 0, 1000000)
})
