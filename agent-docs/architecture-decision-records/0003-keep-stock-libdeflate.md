# ADR 0003 — Keep stock libdeflate, built without SIMD

Status: Accepted (2026-12-23)

## Context

We benchmarked three ways to make the wasm inflate faster:

- **`simd128`**: compile the crate with `-C target-feature=+simd128` and
  libdeflate with `-msimd128`.
- **64-bit words**: libdeflate defines `machine_word_t` as `size_t`, so on
  wasm32 it reads through a 32-bit bit buffer and skips its 64-bit fast path.
  The patch defines `machine_word_t` as `u64` under `__wasm__`.
- **Rattle's decoder**: a Rust port of the inflate in
  [anthropics/rattle](https://github.com/anthropics/rattle/tree/main/rattle/examples/zlib),
  whose README reports decoding about 1.5x as fast as native libdeflate. A table
  entry there can hold two literals or a whole short match. Rattle itself
  compiles only to x86-64 Linux, and its correctness proof does not cover a
  port.

## Decision

Keep stock libdeflate and the current build flags.

## Results

Each cell is the range of median speedups over the current build for three BAMs,
then the speedup for `out.sorted.gff.gz`. Every run used the first 4 MB of a
fixture and interleaved the builds. Ada is an i9-12900K under light load, and
lambda is an idle i9-9820X.

| Host, engine         | 64-bit words      | Rattle port       |
| -------------------- | ----------------- | ----------------- |
| ada, Node 24.21      | 1.02-1.03x, 1.06x | 1.36-1.40x, 1.02x |
| ada, Chromium 161    | 0.92-0.99x, 1.03x | 1.20-1.28x, 0.99x |
| ada, Firefox 162     | 0.94-1.09x, 1.04x | 1.31-1.42x, 1.00x |
| lambda, Node 24.22   | 0.99-1.10x, 1.05x | 1.03-1.13x, 1.00x |
| lambda, Chromium 161 | 1.00-1.07x, 1.02x | 0.97-1.10x, 0.98x |

`simd128` alone measured 0.998-1.004x in Node on ada, over all four fixtures.

## Rationale

- **`simd128` gives no speedup**, because libdeflate's decode loop is scalar. A
  browser without wasm SIMD (Safari before 16.4) would also reject the whole
  module.
- **64-bit words slow two of the BAMs by 7-8%** in Chromium on ada, and the
  gains elsewhere are too small to justify a patched libdeflate.
- **The Rattle port is a new decoder for untrusted input**, about 400 lines with
  an unsafe hot loop that we would fuzz and maintain in place of libdeflate. On
  lambda it gains at most 10% in Chromium.

## When to reopen

Reopen the Rattle port if it decodes BAMs at least 1.2x as fast on Apple Silicon
or AMD, neither of which we measured. It would need a longer differential fuzz
against libdeflate before release. In a 40-second fuzz the port decoded all
8,269 valid streams correctly, and it disagreed with libdeflate on 9 of 8,269
corrupted ones. We looked at three of the 9, and in each the port rejected a
stream that libdeflate accepted.

Reopen 64-bit words if libdeflate adopts them upstream.
