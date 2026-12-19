# cvc5 WASM Server

A WebAssembly build of cvc5 SMT solver with a binary stdin/stdout protocol for use in browsers, Node, wasmtime and other runtimes with WebAssembly exceptions.

## Protocol

Query loop (options are provided before each query):

1. `[4-byte big-endian length][CLI options string]` (length = 0 means shutdown)
   - e.g., `--produce-models --full-saturate-quant`
   - Options are parsed: strip `--`, split on `=`, set as solver options
   - If no `=`, value defaults to `"true"`; `--lang=*` is skipped
2. `[4-byte big-endian length][SMT-LIB query bytes]`
   - Response: `[4-byte big-endian length][result bytes]`

Each query gets a fresh solver instance with the provided options applied.

## Prerequisites

- [Emscripten SDK](https://emscripten.org/docs/getting_started/downloads.html)
- [Binaryen](https://github.com/WebAssembly/binaryen) (for `wasm-as`, `wasm-opt`, `wasm-merge`)

## Build

```bash
./build.sh
```

Produces `cvc5_server_graal.wasm` (see [GraalWasm](#graalwasm)) and `cvc5_server.wasm`, with exceptions in the standard format (`exnref`). It answers wrong options and
texts with `(error "…")`.

`versions.env` pins the solver's commit and the tools, `patches/` has our changes to the solver, and
`build.sh` stops when a version differs. Two builds give the same file.

Deeply nested terms need call stack from the host. Wasmtime gives 512 KB unless told otherwise, as with
`wasmtime run -W max-wasm-stack=8388608`. With that, and in V8, sums nested 5000 deep work.

## Test

```bash
node test_server.mjs cvc5_server.wasm              # V8, the engine of Node and Chrome
node test_server.mjs cvc5_server.wasm --wasmtime
./test_graal.sh                                    # cvc5_server_graal.wasm in GraalWasm, with Java 25
```

## GraalWasm

`cvc5_server_graal.wasm` is for GraalWasm, in which Sireum Logika runs cvc5. It has no exceptions: a wrong option or
text ends the server, where `cvc5_server.wasm` answers with an error. Sireum downloads it as
`cvc5-server-<version>.wasm` from [sireum/rolling](https://github.com/sireum/rolling/releases/tag/cvc5). The other
file is `cvc5-server-<version>-exnref.wasm` there.
