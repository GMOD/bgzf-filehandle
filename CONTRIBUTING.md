# Contributing

## Development

```sh
pnpm install
pnpm test
pnpm build
```

## The wasm bundles

- Git tracks the generated bundles in `src/wasm/`, so working on the TypeScript
  needs no Rust. `pnpm build:esm && pnpm build:es5` builds the JS alone;
  `pnpm build` starts with `build:wasm` and fails without the toolchain.
- `pnpm build:wasm` rebuilds them from `crate/`. It needs rustup, which installs
  the Rust release and wasm target that `crate/rust-toolchain.toml` pins, and a
  clang with a WebAssembly backend for libdeflate's C, which Apple's clang
  lacks. `crate/build-wasm.sh` installs `wasm-bindgen-cli` at the version in
  `Cargo.lock`.
- `build:wasm` also writes `crate/wasm-inputs.sha256`: a hash of `crate/` and
  `scripts/inline-worker.sh`, and a hash of each bundle. `pnpm check:wasm` runs
  first in CI and in `preversion`, and fails when any hash no longer matches, so
  a change to `crate/` can't land without its regenerated bundles.
- The check compares hashes rather than rebuilding, because the bundle bytes
  depend on the machine: clang-20 and clang-21 compile libdeflate to different
  wasm. The bundles CI builds for npm can therefore differ in bytes from the
  committed ones.

## Benchmarks

- `pnpm bench:inflate` times the wasm path against pako, native zlib and
  `DecompressionStream`, one process per arm. It imports `src/`, so it needs no
  build.
- `pnpm bench:pool`, `bench:chunksize`, `bench:largechunk` and `bench:segments`
  measure the worker pool in headless Chrome; see
  [docs/worker-pool.md](docs/worker-pool.md).

## Releasing

Use `pnpm version patch/minor/major` — it runs `check:wasm`, lint, format,
types, tests, build and `test:pack`, regenerates CHANGELOG.md with git-cliff,
then pushes the version tag, which triggers the publish workflow.

The publish workflow uses npm trusted publishing (OIDC, no stored token). The
publish job needs `id-token: write`; trusted publishing attaches provenance
without a `--provenance` flag.

Trusted publishing is already configured for this repo. To set up a new package:
`npm trust github <pkg> --file publish.yml --repo GMOD/<repo> --allow-publish`
(requires npm >=11.15.0 and 2FA).

Once npm publish succeeds, the `release` job creates the GitHub release for the
tag. `scripts/release-notes.sh` extracts the notes from that version's
CHANGELOG.md section; run it with a version to preview a release's notes.
