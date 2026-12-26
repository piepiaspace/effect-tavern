#!/usr/bin/env bash
# Compile the pilot kernels and print the size ledger. Needs blood 0.0.23, clang 16+, wasm-ld and wasm-opt; nobody
# else in the repo does. `build.sh OUT` leaves `search.wasm` and `prose.wasm` (speed) and their `.z.wasm` twins (size).
set -euo pipefail
cd "$(dirname "$0")"
out="${1:-out}"
mkdir -p "$out"
blood="${BLOOD:-blood}"
[ -f package.lock ] || "$blood" pkg lock
optimize=(-Oz --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext
  --enable-mutable-globals --enable-multivalue --enable-reference-types --strip-debug --strip-producers)

build() { # entry file level
  "$blood" build "$1" --cdylib --target wasm32-unknown-unknown --opt "$3" -o "$out/$2.wasm" >/dev/null
  [ "$3" = z ] && { wasm-opt "${optimize[@]}" "$out/$2.wasm" -o "$out/$2.opt" && mv "$out/$2.opt" "$out/$2.wasm"; }
  printf 'size %-22s raw %8d  gzip %7d\n' "$2" "$(stat -c %s "$out/$2.wasm")" "$(gzip -9 -n -c "$out/$2.wasm" | wc -c)"
}

"$blood" check search --all-errors
"$blood" check prose --all-errors
build search.root search 3
build search.root search.z z
build search.root_fuzzy search-fuzzy.z z
build search.root_literals search-literals.z z
build search.root_rank search-rank.z z
build prose.root prose 3
build prose.root prose.z z
build prose.root_markdown prose-markdown.z z
build prose.root_lexer prose-lexer.z z
