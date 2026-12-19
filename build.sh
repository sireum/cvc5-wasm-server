#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"
source versions.env

NPROC="${NPROC:-$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)}"
# Exceptions in the standard format (exnref), which wasmtime and browsers read.
EH_FLAGS="-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=0"
# Messages name source files, which must not depend on where this folder is.
PATH_FLAGS="-ffile-prefix-map=$SCRIPT_DIR=."

# Other versions build other files.
expect() {
  if [ "$2" != "$3" ]; then
    echo "$1 is $2, but versions.env asks for $3" >&2
    exit 1
  fi
}
BINARYEN_N="${BINARYEN_V#version_}"
expect Emscripten "$(emcc -dumpversion)" "$EMSDK_V"
expect Binaryen "$(wasm-opt --version | sed -E 's/^wasm-opt version ([0-9]+).*/\1/')" "${BINARYEN_N%%.*}"

echo "=== Step 1: Fetch and build cvc5 ==="
if [ ! -d cvc5 ]; then
  git clone https://github.com/cvc5/cvc5
fi
git -C cvc5 checkout -f "cvc5-$CVC5_V"
expect "The commit of cvc5-$CVC5_V" "$(git -C cvc5 rev-parse HEAD)" "$CVC5_COMMIT"
# cvc5 asks Emscripten for JavaScript exceptions, which need a JavaScript host.
git -C cvc5 apply "$SCRIPT_DIR/patches/wasm.patch"
# Compilers use it in place of the time of the build.
export SOURCE_DATE_EPOCH="$(git -C cvc5 show -s --format=%ct HEAD)"

rm -rf cvc5/wasm-standalone
(
  cd cvc5
  CFLAGS="$PATH_FLAGS" CXXFLAGS="$PATH_FLAGS" ./configure.sh unrestricted \
    --static --static-binary --auto-download \
    --wasm=WASM \
    --wasm-flags="$EH_FLAGS -sSTANDALONE_WASM -sALLOW_MEMORY_GROWTH=1" \
    --name=wasm-standalone \
    --prefix="$SCRIPT_DIR/cvc5/wasm-standalone/install"
)
make -C cvc5/wasm-standalone -j"$NPROC" install

echo "=== Step 2: Compile cvc5_server.cpp ==="
# Terms are traversed recursively, which needs more than the default stack of 64 KB.
em++ -O2 -std=c++17 $EH_FLAGS $PATH_FLAGS \
  cvc5_server.cpp \
  -Icvc5/wasm-standalone/install/include \
  -Icvc5/wasm-standalone/deps/include \
  -Lcvc5/wasm-standalone/install/lib \
  -Lcvc5/wasm-standalone/lib \
  -Lcvc5/wasm-standalone/deps/lib \
  -lcvc5 -lcvc5parser -lcadical -lpicpoly -lpicpolyxx -lmpfr -lgmp \
  -sSTANDALONE_WASM \
  -sALLOW_MEMORY_GROWTH=1 \
  -sMAXIMUM_MEMORY=4GB \
  -sSTACK_SIZE=8MB \
  -o cvc5_server_linked.wasm

echo "=== Step 3: Resolve the imports that are not WASI ==="
wasm-as --all-features --disable-compact-imports env_stub.wat -o env_stub.wasm
wasm-opt --all-features --disable-compact-imports -O2 cvc5_server_linked.wasm -o cvc5_server_opt.wasm
wasm-merge --all-features --disable-compact-imports \
  cvc5_server_opt.wasm cvc5 \
  env_stub.wasm env \
  -o cvc5_server.wasm

echo "=== Step 4: The file for GraalWasm, which has no exceptions ==="
wasm-opt --strip-eh --all-features --disable-compact-imports -O2 cvc5_server_linked.wasm -o cvc5_server_noeh.wasm
wasm-merge --all-features --disable-compact-imports \
  cvc5_server_noeh.wasm cvc5 \
  env_stub.wasm env \
  -o cvc5_server_graal.wasm

echo "=== Build complete ==="
sha256sum cvc5_server_graal.wasm cvc5_server.wasm
