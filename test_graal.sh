#!/bin/bash
# Runs TestGraal.java with Java 25 or later and the GraalWasm of versions.env.
set -euo pipefail
cd "$(dirname "$0")"
source versions.env

JARS="graalwasm/$GRAALWASM_V"
mkdir -p "$JARS"
for jar in polyglot/polyglot wasm/wasm-language truffle/truffle-runtime truffle/truffle-api truffle/truffle-compiler \
    sdk/jniutils sdk/collections sdk/nativeimage sdk/word; do
  file="$(basename "$jar")-$GRAALWASM_V.jar"
  if [ ! -f "$JARS/$file" ]; then
    curl -fsSL -o "$JARS/$file.part" "https://repo1.maven.org/maven2/org/graalvm/$jar/$GRAALWASM_V/$file"
    mv "$JARS/$file.part" "$JARS/$file"
  fi
done
"${JAVA:-java}" --enable-native-access=ALL-UNNAMED -cp "$JARS/*" TestGraal.java "${1:-cvc5_server_graal.wasm}"
