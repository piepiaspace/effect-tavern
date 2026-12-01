# Server, Storage & CLI Standards (`packages/server`)

Hard engineering invariants for the SQLite library, card shelf, HTTP/SSE host, and `tavern` CLI.

## SQLite Migrations

- Any schema change requires a new `user_version` step in `packages/server/src/data.ts` `upgrade`: a stamped library skips initial `CREATE` statements on open.
- Migrate cleanly in one step; do not retain dual-track legacy compatibility paths in runtime, server, or client.

## Payload, Network & Config Boundaries

- Card payloads cap at `CARD_BYTES` (32 MB, `packages/runtime/src/library.ts`); every other request body caps at 1 MB.
- Every remote fetch for the player goes through `packages/server/src/remote.ts` (https-only, timeout, size ceiling).
- CLI flags and environment variables are read only in `packages/server/src/cli/config.ts`.

## Cards, Shelf & Workshop

- Ship no embedded cards and read no card directory beside the binary. The YAML cards under `packages/runtime/test/cards/` are strictly test fixtures (`shelf(data).install(...)`) and never read outside `test/` or published as examples.
- Workshop edits write the shelf directly with optimistic revision checks (`GET`/`PUT /cards/<id>/whole`; a concurrent change returns `409 card-changed`, never silent overwrite) and preserve untouched fields (`cardOf(card, manuscriptOf(card))` equals `card`).

## CLI Lifecycle & Logbook

- Local refusal codes go through `term/explain` (words in both locale tables). 48-column CLI transcripts live in `packages/server/test/lifecycle.golden.txt` (`GOLDEN_WRITE=1 bun run test lifecycle` updates them).
- `tavern stop` leaves dev sessions (`"dev": true` in `tavern.db.address`) untouched.
- All running-server output and `<data>/log/turns.jsonl` flow through `packages/server/src/logbook.ts`; CLI commands and tests print none of it.
