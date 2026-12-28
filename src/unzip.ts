import { Inflate } from 'pako-esm2'

import { scanBgzfBlocks } from './bgzfBlockScan.ts'
import {
  MAX_INFLATE_BYTES,
  inflateFootprint,
  inflateHere,
  inflateInRuns,
  scannedInput,
} from './inflateBlocks.ts'
import { concatUint8Array } from './util.ts'
import {
  decompressAll,
  decompressChunkSlice,
} from './wasm/bgzf-wasm-inlined.js'

import type { BgzfBlockInfo } from './bgzfBlockScan.ts'
import type { BgzfWorkerPool } from './workerPool.ts'

/**
 * A position in the uncompressed data: which BGZF block (by its compressed
 * offset in the file), and how far into that block's decompressed bytes.
 */
export interface VirtualOffset {
  blockPosition: number
  dataPosition: number
}

/**
 * A range between two virtual offsets — what a BAI or TBI resolves a query to.
 * It covers a run of consecutive BGZF blocks and usually starts and ends
 * partway through the first and last of them.
 */
export interface Chunk {
  minv: VirtualOffset
  maxv: VirtualOffset
}

const BGZF_MIN_BLOCK_SIZE = 26

function hasGzipHeader(data: Uint8Array) {
  return data[0] === 0x1f && data[1] === 0x8b
}

// Mirrors the header check in the wasm `parse_block`: gzip magic, deflate
// method, FEXTRA flag, XLEN=6 and the 'BC' extra-subfield id. Checked here so
// non-bgzf input never reaches wasm — see the comment in unzip().
function hasBgzfHeader(data: Uint8Array) {
  return (
    data.length >= BGZF_MIN_BLOCK_SIZE &&
    hasGzipHeader(data) &&
    data[2] === 8 &&
    data[3] === 4 &&
    data[10] === 6 &&
    data[12] === 0x42 &&
    data[13] === 0x43
  )
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : `${error}`
}

/**
 * Every member of a gzip file, which may hold several back to back (`cat a.gz
 * b.gz`); gunzip decodes them as one stream. Bytes after the last member that
 * do not open another are ignored, as gunzip ignores trailing garbage.
 */
function ungzipMembers(inputData: Uint8Array) {
  const members: Uint8Array[] = []
  let offset = 0
  while (
    offset < inputData.length &&
    hasGzipHeader(inputData.subarray(offset))
  ) {
    const inflator = new Inflate(undefined)
    // With Z_FINISH, pako returns a truncated member's prefix as success.
    // Without it, `ended` stays false until pako reads and checks the trailer
    inflator.push(inputData.subarray(offset), false)
    if (inflator.err) {
      throw new Error(
        `problem decompressing gzip: ${inflator.msg || `zlib error ${inflator.err}`}`,
      )
    }
    if (!inflator.ended) {
      throw new Error('problem decompressing gzip: unexpected end of file')
    }
    members.push(inflator.result as Uint8Array)
    offset += inflator.strm!.next_in
  }
  return members.length === 1 ? members[0]! : concatUint8Array(members)
}

// DecompressionStream rejects a second member, so a file with several takes
// the pako path, which also gives the error for corrupt or truncated input
async function decompressGzip(inputData: Uint8Array) {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Blob([inputData as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new DecompressionStream('gzip'))
      return new Uint8Array(await new Response(stream).arrayBuffer())
    } catch {
      return ungzipMembers(inputData)
    }
  }
  return ungzipMembers(inputData)
}

function wrapGzipHeaderError(error: unknown) {
  if (errorMessage(error).includes('invalid gzip header')) {
    return new Error(
      'problem decompressing block: incorrect gzip header check',
      { cause: error },
    )
  }
  return error
}

// The return type is annotated rather than inferred. `decompressAll` comes from
// the inlined wasm bundle, which is untyped JS, so inference makes this
// `Promise<any>` — and that `any` is published in the .d.ts and flows straight
// into consumers (@gmod/bam's csi.ts reads .buffer/.byteOffset/.subarray off it
// completely unchecked). The Rust returns `Vec<u8>`, i.e. a Uint8Array.
export async function unzip(inputData: Uint8Array): Promise<Uint8Array> {
  // Reading past EOF yields an empty buffer; decompressing nothing is nothing
  // rather than an error.
  if (inputData.length === 0) {
    return new Uint8Array(0)
  }
  // Sniff the header in JS before handing off to wasm. Calling into wasm
  // copies the whole input into the wasm heap, and that heap can only grow —
  // so routing a plain (non-bgzf) gzip file through wasm just to have it
  // rejected would permanently reserve the file's full size.
  if (!hasBgzfHeader(inputData)) {
    if (hasGzipHeader(inputData)) {
      return decompressGzip(inputData)
    }
    throw new Error(
      'problem decompressing block: not a valid bgzf or gzip block',
    )
  }
  const blocks = scanBgzfBlocks(inputData, 0, Infinity)
  try {
    return inflateFootprint(blocks) > MAX_INFLATE_BYTES
      ? await inflateInRuns(inputData, blocks)
      : await decompressAll(scannedInput(inputData, blocks))
  } catch (error) {
    // A valid-looking header that wasm still rejects means the first block is
    // truncated; the generic gzip path gives a better error for that.
    if (errorMessage(error).includes('invalid bgzf header')) {
      return decompressGzip(inputData)
    }
    throw wrapGzipHeaderError(error)
  }
}

/**
 * A decompressed BGZF chunk, from `minv` through the byte at `maxv`. Per block
 * it spans, `cpositions` has that block's compressed offset in the file, and
 * `dpositions` its offset in `buffer` plus `minv.dataPosition`, so the first
 * entry is `minv.dataPosition`. Together they let a caller turn a byte offset
 * in `buffer` back into a virtual file offset — see @gmod/tabix and @gmod/bam.
 * Both have one more entry than there are blocks: the end of the last one, even
 * where the data stops before `maxv`, as it does in a file with no EOF block.
 *
 * Annotated rather than inferred, for the same reason as {@link unzip}: it is
 * derived from the untyped inlined-wasm bundle, and whatever tsc makes of that
 * is what gets published in the .d.ts.
 */
export interface ChunkSlice {
  buffer: Uint8Array
  cpositions: Float64Array
  dpositions: Float64Array
}

/**
 * Reassemble a chunk slice from independently decompressed blocks.
 *
 * Mirrors what `decompress_chunk_slice` does in wasm: trim the first block to
 * `minv.dataPosition` and the one at `maxv` to `maxv.dataPosition`, and record
 * each block's compressed offset and its uncompressed offset within the result,
 * then where the last block ends.
 */
function trimBlocks(
  blocks: Uint8Array[],
  infos: BgzfBlockInfo[],
  minv: VirtualOffset,
  maxv: VirtualOffset,
) {
  const cpositions: number[] = []
  const dpositions: number[] = []
  const slices: Uint8Array[] = []
  let dpos = minv.dataPosition
  let end = minv.blockPosition

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    const info = infos[i]!
    const isLast = info.filePosition >= maxv.blockPosition

    cpositions.push(info.filePosition)
    dpositions.push(dpos)

    const start = i === 0 ? minv.dataPosition : 0
    const stop = isLast
      ? Math.min(maxv.dataPosition + 1, block.length)
      : block.length
    if (start < stop) {
      slices.push(block.subarray(start, stop))
    }
    dpos += Math.max(0, block.length - start)

    end = info.filePosition + info.compressedSize
    if (isLast) {
      break
    }
  }
  cpositions.push(end)
  dpositions.push(dpos)

  return {
    slices,
    // Float64Array to match the wasm path's shape exactly — a caller must not
    // be able to tell which one produced its result
    cpositions: Float64Array.from(cpositions),
    dpositions: Float64Array.from(dpositions),
  }
}

function assembleChunkSliceResult(
  blocks: Uint8Array[],
  infos: BgzfBlockInfo[],
  minv: VirtualOffset,
  maxv: VirtualOffset,
): ChunkSlice {
  const { slices, cpositions, dpositions } = trimBlocks(
    blocks,
    infos,
    minv,
    maxv,
  )
  return { buffer: concatUint8Array(slices), cpositions, dpositions }
}

/**
 * A chunk slice whose bytes are split across several buffers, in order. Joined,
 * `segments` are exactly `ChunkSlice.buffer`, and `cpositions`/`dpositions`
 * are the same as {@link ChunkSlice}'s. Each segment is a view, possibly at a
 * nonzero `byteOffset`, into a buffer that can be larger than the segment.
 */
export interface ChunkSegments {
  segments: Uint8Array[]
  cpositions: Float64Array
  dpositions: Float64Array
}

function mergeContiguous(slices: Uint8Array[]) {
  const segments: Uint8Array[] = []
  let current: Uint8Array | undefined
  for (const slice of slices) {
    if (
      current?.buffer === slice.buffer &&
      current.byteOffset + current.length === slice.byteOffset
    ) {
      current = new Uint8Array(
        current.buffer,
        current.byteOffset,
        current.length + slice.length,
      )
    } else {
      if (current) {
        segments.push(current)
      }
      current = slice
    }
  }
  if (current) {
    segments.push(current)
  }
  return segments
}

/**
 * {@link unzipChunkSlice} without the final copy. A pooled chunk comes back as
 * one segment per worker call, which spares the calling thread a serial pass
 * over the whole decompressed chunk; a consumer has to handle a record or line
 * that straddles two segments.
 */
export async function unzipChunkSegments(
  inputData: Uint8Array,
  chunk: Chunk,
  workerPool?: BgzfWorkerPool,
): Promise<ChunkSegments> {
  const { minv, maxv } = chunk
  const blocks = scanBgzfBlocks(
    inputData,
    minv.blockPosition,
    maxv.blockPosition,
  )
  const inflated = await inflateEachBlock(inputData, blocks, workerPool)
  if (inflated) {
    const { slices, cpositions, dpositions } = trimBlocks(
      inflated,
      blocks,
      minv,
      maxv,
    )
    return { segments: mergeContiguous(slices), cpositions, dpositions }
  }
  const { buffer, cpositions, dpositions } = await decompressChunkInOneCall(
    inputData,
    blocks,
    chunk,
  )
  return { segments: [buffer], cpositions, dpositions }
}

/**
 * The smallest chunk, in inflated bytes, that `unzipChunkSlice` hands to a
 * pool. Below it the round trip and the input copy cost more than the
 * parallelism returns: in the chunk-size table in docs/worker-pool.md every BAM
 * fixture turned positive by eight blocks, 0.4-0.5MB out, and at two to four
 * blocks most lost. A reader that only ever asks for smaller chunks never boots
 * a shared pool's workers at all.
 */
export const POOL_MIN_DECOMPRESSED_BYTES = 400_000

function decompressedBytes(blocks: BgzfBlockInfo[]) {
  let total = 0
  for (const block of blocks) {
    total += block.decompressedSize
  }
  return total
}

/**
 * Each block inflated separately: through the pool when there is one and the
 * chunk is worth it, or on this thread when one wasm call would exceed
 * `MAX_INFLATE_BYTES`. Undefined when a single call is the cheaper path.
 */
async function inflateEachBlock(
  inputData: Uint8Array,
  blocks: BgzfBlockInfo[],
  workerPool?: BgzfWorkerPool,
) {
  if (workerPool && decompressedBytes(blocks) >= POOL_MIN_DECOMPRESSED_BYTES) {
    return (await workerPool.decompressBlocks(inputData, blocks)).blocks
  }
  if (inflateFootprint(blocks) > MAX_INFLATE_BYTES) {
    return (await inflateHere(inputData, blocks)).blocks
  }
  return undefined
}

async function decompressChunkInOneCall(
  inputData: Uint8Array,
  blocks: BgzfBlockInfo[],
  { minv, maxv }: Chunk,
): Promise<ChunkSlice> {
  try {
    const result = await decompressChunkSlice(
      scannedInput(inputData, blocks),
      minv.blockPosition,
      minv.dataPosition,
      maxv.blockPosition,
      maxv.dataPosition,
    )
    return {
      buffer: result.buffer,
      cpositions: result.cpositions,
      dpositions: result.dpositions,
    }
  } catch (error) {
    throw wrapGzipHeaderError(error)
  }
}

export async function unzipChunkSlice(
  inputData: Uint8Array,
  chunk: Chunk,
  workerPool?: BgzfWorkerPool,
): Promise<ChunkSlice> {
  const { minv, maxv } = chunk
  const blocks = scanBgzfBlocks(
    inputData,
    minv.blockPosition,
    maxv.blockPosition,
  )
  const inflated = await inflateEachBlock(inputData, blocks, workerPool)
  return inflated
    ? assembleChunkSliceResult(inflated, blocks, minv, maxv)
    : decompressChunkInOneCall(inputData, blocks, chunk)
}
