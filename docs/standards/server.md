# Server, Storage & CLI Standards (`packages/server`)

Irreducible invariants for the SQLite library, card shelf, HTTP/SSE host, and `tavern` CLI (env-read isolation and package import boundaries are enforced by lint).

## SQLite Migrations

- Any schema change requires a new `user_version` step in `packages/server/src/sqlite.ts` `upgrade`: a stamped library skips initial `CREATE` statements on open.

## Network & Shelf Boundaries

- Every remote fetch for the player goes through `packages/server/src/remote.ts` (https-only, timeout, size ceiling).
- Ship no embedded cards and read no card directory beside the binary.

## CLI Lifecycle & Logbook

- Local refusal codes go through `term/explain` (both locale tables) and keep 48-column CLI output invariants tested in `packages/server/test/lifecycle.test.ts`.
- All running-server output and `<data>/log/turns.jsonl` flow through `packages/server/src/logbook.ts`; CLI commands and tests print none of it.
