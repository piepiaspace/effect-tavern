# Desktop & Mobile App Standards (`packages/app`)

Irreducible invariants for the MyGo WebView app (`packages/app`) and any SQLite/host paths that run inside it.

## Main-Thread SQLite Sync Bridge (`/__db`)

- SQLite stays on the page's main thread over synchronous requests to `/__db` (Android's request-body bridge exists only on the main frame). Batch reads and writes (`GET /locals`, Go `dbBatch`) instead of shattering one operation into multiple sequential sync XHRs.
- Avoid nested transactions when combining `data.transaction` with `batch()`-based writers (Go `dbBatch` fails with `cannot start a transaction within a transaction`).

## Desktop Loopback (`loopback.go`, `loopback_bridge.go`, `web/loopback.ts`)

- The Go side of an outside request never takes `dbMu` and never waits on the page while holding a lock: requests reach the page over its inbox (`Host.ServeLoopback`, a MyGo channel), answers come back by the page's own call (`Host.AnswerLoopback`, a MyGo source). A test holds `dbMu` while a request crosses.
- Cancellation runs both ways and an abort is never closed as whole: the client leaving sends the page a cancel; the page aborting or reloading cuts the HTTP response (`http.ErrAbortHandler`).
- The door's four checks (Host, Origin, 2 MiB, constant-time Bearer) stay in Go; the page trusts `x-tavern-via: loopback` (server `outside.ts`) because only the bridge sets it there. Phones have no listener.

## WebView & Platform Constraints

- Android waits 60s for a response to begin: any Go handler that blocks on user input (e.g. `save.go`) writes its status and flushes headers before blocking, then answers in the body.
- Uploads from the page to Go send raw bytes (WebKit drops `Blob` bodies on custom schemes).
- Recovery (`recovery.go`) acts on the process-gone signal alone; a live page blocking on Go is intentional.

- Build with `bun run mygo build`, never bare `go tool mygo`: `patched-mygo.ts` applies `patches/mygo@<version>.patch` to MyGo's Android host. A MyGo bump carries the patch over or drops it once upstream has the fix.

## Host Seam & Appearance

- Add host capabilities strictly in order: `packages/client/src/host.ts` (`Host` interface) → `packages/app/web/host.ts` (`tavernHost`) → Go (`host.go` via `mygo.call("Host.<Method>")`, or a custom scheme path for bodies too large for JSON) → `packages/app/test/page.test.ts`.
- Appearance (`system`, `light`, `dark`) belongs to Go (`preferences.json` + `Theme.SetSource`); keep `minSdk` at MyGo's default (26).

## Cross-OS Go Verification

- When changing Go code, run `gofmt -l .`, `go vet ./...`, and `GOOS=darwin` / `GOOS=windows go vet ./...` in `packages/app` in addition to `bun run verify`.
