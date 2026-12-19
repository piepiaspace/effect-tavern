#!/usr/bin/env sh
# Offline card verification loop: check → zero-token test → view binding report (when views exist).
# Usage:
#   skills/card-author/scripts/verify-card.sh <card.yaml|card-dir> [scenario.yaml]
set -eu

if [ $# -lt 1 ]; then
  echo "Usage: $0 <card.yaml|card-dir> [scenario.yaml]" >&2
  exit 2
fi

card="$1"
scenario="${2:-}"

echo "==> card check: $card"
bun run tavern card check "$card"

shape=$(bun -e '
  const fs = require("node:fs"), path = require("node:path");
  let p = process.argv[1];
  if (fs.statSync(p).isDirectory()) {
    p = fs.readdirSync(p).map(f => path.join(p, f)).find(f => /\.(ya?ml|json)$/i.test(f) && !/\.(scenario|storybook|pack)\./i.test(f));
  }
  const doc = p ? Bun.YAML.parse(fs.readFileSync(p, "utf8")) : null;
  const views = Array.isArray(doc?.views) && doc.views.length > 0 ? "1" : "0";
  const greetings = Array.isArray(doc?.greetings) && doc.greetings.length > 0 ? "1" : "0";
  process.stdout.write(`${views}:${greetings}:${p ?? process.argv[1]}`);
' "$card")

has_views="${shape%%:*}"
rest="${shape#*:}"
has_greetings="${rest%%:*}"
card_file="${rest#*:}"

if [ -n "$scenario" ]; then
  echo "==> card test: $card_file ($scenario)"
  bun run tavern card test "$card_file" "$scenario"
elif [ "$has_greetings" = "1" ]; then
  echo "==> card test (smoke): $card_file"
  bun run tavern card test "$card_file"
fi

if [ "$has_views" = "1" ]; then
  if [ -n "$scenario" ]; then
    echo "==> card view --views: $card_file ($scenario)"
    bun run tavern card view "$card_file" --views --scenario "$scenario"
  else
    echo "==> card view --views: $card_file"
    bun run tavern card view "$card_file" --views
  fi
fi
