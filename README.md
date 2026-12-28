# @gmod/bgzf-filehandle

[![NPM version](https://img.shields.io/npm/v/@gmod/bgzf-filehandle.svg?style=flat-square)](https://npmjs.org/package/@gmod/bgzf-filehandle)
[![Build Status](https://img.shields.io/github/actions/workflow/status/GMOD/bgzf-filehandle/publish.yml?branch=main)](https://github.com/GMOD/bgzf-filehandle/actions/workflows/publish.yml)

Reads and decompresses [BGZF](http://www.htslib.org/doc/bgzip.html) files, the
block-gzipped format that `bgzip` writes and that BAM and tabix files use.
[@gmod/bam](https://github.com/GMOD/bam-js),
[@gmod/tabix](https://github.com/GMOD/tabix-js) and
[@gmod/indexedfasta](https://github.com/GMOD/indexedfasta-js) build on it.

| you have                            | use                                   |
| ----------------------------------- | ------------------------------------- |
| a bgzip file and its `.gzi` index   | [`BgzfFilehandle`](#bgzffilehandle)   |
| a whole BGZF or gzip file in memory | [`unzip`](#unzip)                     |
| a chunk from a BAM or tabix index   | [`unzipChunkSlice`](#unzipchunkslice) |

It decompresses with [libdeflate](https://github.com/ebiggers/libdeflate),
compiled to WebAssembly and inlined in the JavaScript, so there is no `.wasm`
file to serve. On this repo's fixtures it runs 2-3x faster than pako
([benchmarks](docs/optimizations.md)).

## Install

```sh
npm install @gmod/bgzf-filehandle generic-filehandle2
```

## BgzfFilehandle

Reads a range of the decompressed data without decompressing the whole file:

```typescript
import { BgzfFilehandle } from '@gmod/bgzf-filehandle'
import { LocalFile } from 'generic-filehandle2'

const f = new BgzfFilehandle({
  filehandle: new LocalFile('my_file.gz'),
  gziFilehandle: new LocalFile('my_file.gz.gzi'),
})

const data = await f.read(300, 0) // length, position
```

- Create the index with `bgzip -i my_file`, or `bgzip -r my_file.gz` for an
  existing file.
- For a remote file, pass a `RemoteFileWithRangeCache` from
  [`@gmod/range-cache-filehandle`](https://github.com/GMOD/range-cache-filehandle)
  for each filehandle.
- `read(length, position)` is the only method. A `BgzfFilehandle` has no `stat`,
  `readFile` or `close`, and `read` takes no `AbortSignal`.

## unzip

Decompresses a BGZF or plain gzip buffer:

```typescript
import { unzip } from '@gmod/bgzf-filehandle'

const decompressed = await unzip(compressedData)
```

`unzip` checks less on BGZF than on plain gzip:

- A BGZF file cut short after its first block gives the data before the cut and
  no error. Plain gzip that is cut short throws.
- BGZF checksums are not verified.

## unzipChunkSlice

Decompresses a chunk `{minv, maxv}` from a BAI or TBI index, where each end is a
virtual offset `{blockPosition, dataPosition}`:

```typescript
import { MAX_BGZF_BLOCK_SIZE, unzipChunkSlice } from '@gmod/bgzf-filehandle'

// read one max-size block past maxv, since the index does not give that
// block's length
const compressedData = await filehandle.read(
  maxv.blockPosition + MAX_BGZF_BLOCK_SIZE - minv.blockPosition,
  minv.blockPosition,
)
const { buffer, cpositions, dpositions } = await unzipChunkSlice(
  compressedData,
  { minv, maxv },
)
```

- `buffer` runs from `minv` up to and including the byte at `maxv`.
- `cpositions` has the file offset of each block, then the end of the last
  block.
- `dpositions` has decompressed offsets counted from the start of the first
  block: where `buffer` starts (`minv.dataPosition`), then the start of each
  later block, then the end of the last block. Subtract `minv.dataPosition` from
  an entry to get a position in `buffer`.

The two arrays convert a position in `buffer` to a virtual offset, which gives a
feature the same ID whichever chunk it was read from.

### Decompressing in Web Workers

A third argument spreads the blocks across Web Workers, which makes a
multi-megabyte chunk 1.1-2.0x faster
([docs/worker-pool.md](docs/worker-pool.md)):

```typescript
import { getSharedWorkerPool } from '@gmod/bgzf-filehandle'

const pool = await getSharedWorkerPool() // undefined without Worker support
const result = await unzipChunkSlice(compressedData, { minv, maxv }, pool)
```

`unzipChunkSegments` takes the same arguments and skips the final copy into one
buffer, for readers that can parse across segment boundaries
([docs/worker-pool.md](docs/worker-pool.md#skipping-the-final-copy-with-unzipchunksegments)).

## Docs

- [docs/optimizations.md](docs/optimizations.md): terms, benchmarks, and
  [why not `DecompressionStream`](docs/optimizations.md#why-not-decompressionstream-for-everything)
- [docs/worker-pool.md](docs/worker-pool.md): sizing, lifecycle and measurements

## Academic use

Written with [NHGRI](http://genome.gov) funding as part of
[JBrowse](http://jbrowse.org). If you use this in a publication, please cite the
most recent JBrowse paper at [jbrowse.org](http://jbrowse.org).

## License

MIT © [Robert Buels](https://github.com/rbuels),
[Colin Diesh](https://github.com/cmdcolin)
