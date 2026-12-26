#!/usr/bin/env bash
# Compile the pilot kernels and print the size ledger. Needs blood 0.0.23, clang 16+, wasm-ld, wasm-opt and git;
# nobody else in the repo does. `build.sh OUT` leaves `search.wasm` and `prose.wasm` (speed) and `*.z.wasm` (size).
# A cdylib keeps every export of its package, so a part is weighed in a copy of the package that exports only it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
out="$(mkdir -p "${1:-$here/out}" && cd "${1:-$here/out}" && pwd)"
blood="${BLOOD:-blood}"
optimize=(-Oz --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext
  --enable-mutable-globals --enable-multivalue --enable-reference-types --strip-debug --strip-producers)

build() { # entry file level
  "$blood" build "$1" --cdylib --target wasm32-unknown-unknown --opt "$3" -o "$out/$2.wasm" >/dev/null
  if [ "$3" = z ]; then wasm-opt "${optimize[@]}" "$out/$2.wasm" -o "$out/$2.opt" && mv "$out/$2.opt" "$out/$2.wasm"; fi
  printf 'size %-22s raw %8d  gzip %7d\n' "$2" "$(stat -c %s "$out/$2.wasm")" "$(gzip -9 -n -c "$out/$2.wasm" | wc -c)"
}

part() { # package root file exports-to-keep [workspace holding vendored packages under pkg/]
  local dir members="\"$1\""
  dir="$(mktemp -d)"
  cp -r "$here/$1" "$dir/$1"
  # drop every other export whole: its doc, its attribute, and its body to the closing brace
  awk -v keep="^@export[(]\"($4)\"[)]" '
    cut == 1 { cut = ($0 ~ /\}$/) ? 0 : 2; next }
    cut == 2 { if ($0 ~ /^\}/) cut = 0; next }
    /^\/\/\// { doc = doc $0 "\n"; next }
    /^@export\(/ && $0 !~ keep { cut = 1; doc = ""; next }
    { printf "%s%s\n", doc, $0; doc = "" }' "$here/$1/$1.blood" >"$dir/$1/$1.blood"
  sed -i -E "s/entry: \"[^\"]*\"/entry: \"$1.$2\"/" "$dir/$1/package.blood"
  if [ -n "${5:-}" ]; then
    cp -r "$5/pkg" "$dir/pkg"
    for p in "$5"/pkg/*; do
      members="$members, \"pkg/$(basename "$p")\""
      sed -i "s/name: \"$(basename "$p")\", source: .Blood/name: \"$(basename "$p")\"/" "$dir/$1/package.blood"
    done
  fi
  printf 'Workspace { members: [%s], toolchain: "0.0.23" }\n' "$members" >"$dir/workspace.blood"
  (cd "$dir" && "$blood" pkg lock >/dev/null && "$blood" check "$1" --all-errors >/dev/null && build "$1.$2" "$3" z)
}

# Upstream's Markdown reader with its two renderers made unreachable: the parser a rewrite would start from.
parser_only() {
  local src dir
  src="$(mktemp -d)" dir="$(mktemp -d)"
  git -c advice.detachedHead=false clone -q --depth 1 --branch v0.0.23 --filter=blob:none --sparse \
    https://github.com/anomalyco/blood "$src"
  git -C "$src" sparse-checkout set pkg/md pkg/html pkg/ansi
  mkdir "$dir/pkg"
  cp -r "$src/pkg/md" "$src/pkg/html" "$src/pkg/ansi" "$dir/pkg/"
  sed -i -E \
    -e 's/let is_html: bool = .*/let is_html: bool = false/' \
    -e 's/let is_ansi: bool = .*/let is_ansi: bool = false/' \
    -e 's/^( *)\.Html \{ opts \} => htm_blocks\(.*/\1.Html { .. } => (),/' \
    -e 's/^( *)\.Ansi \{ width \} => ans_blocks\(.*/\1.Ansi { .. } => (),/' \
    -e 's/if d\.output is \.Ansi \{ \.\. \} \{/if false {/' "$dir/pkg/md/stream.blood"
  # and, for the second weighing, without HTML's 2231 named entities (micromark carries that table too)
  if [ "${1:-}" = no-entities ]; then
    sed -i -E 's/let len = html\.named_entity_into\(.*/let len: u64 = 0/' "$dir/pkg/md/entity.blood"
  fi
  echo "$dir"
}

cd "$here"
[ -f package.lock ] || "$blood" pkg lock
for name in search prose floor; do "$blood" check "$name" --all-errors; done
build search.root search 3
build search.root search.z z
build prose.root prose 3
build prose.root prose.z z
build floor.root floor.z z
status=0
part search root_fuzzy search-fuzzy.z 'search_(new|free|load|fuzzy|root_fuzzy)' || status=1
part search root_literals search-literals.z 'search_(new|free|load|literals|root_literals)' || status=1
part search root_rank search-rank.z 'search_(new|free|load|rank|root_rank)' || status=1
part prose root_markdown prose-markdown.z 'prose_(markdown|root_markdown)' || status=1
part prose root_lexer prose-lexer.z 'prose_(lexer_new|lexer_free|lexer_feed|root_lexer)' || status=1
vendored="$(parser_only)"
part prose root_markdown prose-parser.z 'prose_(markdown|root_markdown)' "$vendored" || status=1
vendored="$(parser_only no-entities)"
part prose root_markdown prose-parser-bare.z 'prose_(markdown|root_markdown)' "$vendored" || status=1
exit $status
