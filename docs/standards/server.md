# Server, Storage & CLI Standards (`packages/server`)

Irreducible invariants for the SQLite library, card shelf, HTTP/SSE host, and `tavern` CLI (env-read isolation and package import boundaries are enforced by lint).

## SQLite Migrations

- Any schema change requires a new `user_version` step in `packages/server/src/sqlite-schema.ts` `steps`: a stamped library skips initial `CREATE` statements on open.
- A step that rebuilds a table other tables reference declares `rebuilds`: foreign keys go off around its transaction alone (inside one the pragma is a no-op and the drop cascades), and `pragma foreign_key_check` must come back empty before it commits.
- A step runs over the app's `/__db` bridge too: a fixed number of statements whatever the library holds (bulk writes through `json_each`), and no `batch()` inside its transaction.

## Network & Shelf Boundaries

- Every remote fetch for the player goes through `packages/server/src/remote.ts` (https-only, timeout, size ceiling).
- Every request a listener serves passes `packages/server/src/request-gate.ts` first. A name counts by who can answer for it, never by "public DNS cannot hand it out": with a loopback bind only addresses, `localhost` and `TAVERN_HOSTS` pass.
- No GET (or HEAD) on the API changes anything: a cross-site GET can arrive with neither `Origin` nor `Sec-Fetch-Site` (a plain-http page, an older browser) and pass the gate. State changes take POST, PUT, PATCH or DELETE.
- Ship no embedded cards and read no card directory beside the binary.

## CLI Lifecycle & Logbook

- Local refusal codes go through `term/explain` (both locale tables) and keep 48-column CLI output invariants tested in `packages/server/test/lifecycle.test.ts`.
- All running-server output and `<data>/log/turns.jsonl` flow through `packages/server/src/logbook.ts`; CLI commands and tests print none of it.
