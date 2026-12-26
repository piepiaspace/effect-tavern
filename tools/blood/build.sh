#!/usr/bin/env bash
# Compile the pilot kernels. Needs blood 0.0.23, clang 16+, wasm-ld and wasm-opt; nobody else in the repo does.
set -euo pipefail
cd "$(dirname "$0")"
out="${1:-out}"
mkdir -p "$out"
blood="${BLOOD:-blood}"
[ -f package.lock ] || "$blood" pkg lock
for name in "${@:2}"; do
  "$blood" check "$name" --all-errors || exit 1
  "$blood" build "$name" --cdylib --target wasm32-unknown-unknown -o "$out/$name.raw.wasm"
  wasm-opt -Oz --all-features --strip-debug --strip-producers "$out/$name.raw.wasm" -o "$out/$name.wasm"
  printf '%s raw=%s oz=%s gz=%s\n' "$name" "$(stat -c %s "$out/$name.raw.wasm")" "$(stat -c %s "$out/$name.wasm")" \
    "$(gzip -9 -c "$out/$name.wasm" | wc -c)"
done
