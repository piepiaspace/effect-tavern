#!/usr/bin/env sh
# Offline card verification loop: check → optional scenario test → view binding report.
# Usage:
#   skills/card-author/scripts/verify-card.sh <card.yaml> [scenario.yaml]
set -eu

if [ $# -lt 1 ]; then
  echo "Usage: $0 <card.yaml> [scenario.yaml]" >&2
  exit 2
fi

card="$1"
scenario="${2:-}"

echo "==> card check: $card"
bun run tavern card check "$card"

if [ -n "$scenario" ]; then
  echo "==> card test: $card ($scenario)"
  bun run tavern card test "$card" "$scenario"
  echo "==> card view --views: $card ($scenario)"
  bun run tavern card view "$card" --views --scenario "$scenario"
else
  echo "==> card view --views: $card"
  bun run tavern card view "$card" --views
fi
