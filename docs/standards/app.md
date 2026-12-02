# Desktop & Mobile App Standards (`packages/app`)

Hard engineering invariants for the MyGo WebView app (`packages/app`) and any SQLite/host paths that run inside it.

## Main-Thread SQLite Sync Bridge (`/__db`)

- SQLite stays on the page's main thread over synchronous requests to `/__db` (Android's request-body bridge exists only on the main frame). Batch reads and writes (`GET /locals`, Go `dbBatch`) instead of shattering one operation into multiple sequential sync XHRs.
- Avoid nested transactions when combining `data.transaction` with `batch()`-based writers (Go `dbBatch` fails with `cannot start a transaction within a transaction`).
- Keep `packages/app/test/page.test.ts` request budget assertions (`bridgeRequests`) intact — never drop budget guards to hide extra round trips.

## WebView & Platform Constraints

- Android waits 60s for a response to begin: any Go handler that blocks on user input (e.g. `save.go`) writes its status and flushes headers before blocking, then answers in the body.
- Uploads from the page to Go send raw bytes (WebKit drops `Blob` bodies on custom schemes).
- Recovery (`recovery.go`) acts on the process-gone signal alone; a live page blocking on Go is intentional.

## Host Seam & Appearance

- Add host capabilities strictly in order: `packages/client/src/host.ts` (`Host` interface) → `packages/app/web/host.ts` (`tavernHost`) → Go (`host.go` via `mygo.call("Host.<Method>")`, or a custom scheme path for bodies too large for JSON) → `packages/app/test/page.test.ts`.
- Appearance (`system`, `light`, `dark`) belongs to Go (`preferences.json` + `Theme.SetSource`); keep `minSdk` at MyGo's default (26).

## Verification (in `packages/app`)

- `bun run verify` runs `go test -count=1 ./...` and `test/page.test.ts` (under browser globals with no Bun/Node APIs).
- Also run `gofmt -l .`, `go vet ./...`, and `GOOS=darwin` / `GOOS=windows go vet ./...` when changing Go code.
