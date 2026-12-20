// The server in the page: the library is Go's (db.go, reached through sqlite.ts), the model whatever the player's
// routing names, and the client's fetch of /api is answered by the server's own handler, the Wire a listener mounts.
// The cards' bundle files are Go's too (media.go), reached by plain requests (media-cas.ts), never through the library.
// An outside agent's request reaches the same handler through the desktop loopback (loopback.ts), whose inbox the page
// opens at once: what comes before the server is up waits for it.
import { served } from "./host.ts"
import { showFailure, started } from "./failure.ts"
import { preparePageSandbox } from "./sandbox.ts"
import { hostMediaCas } from "./media-cas.ts"
import { type LoopbackRuntime, serveLoopback } from "./loopback.ts"
import { openSqlite } from "@effect-tavern/server/src/sqlite.ts"
import { standalone } from "@effect-tavern/server/src/host.ts"
import { refresh } from "@effect-tavern/server/src/names.ts"

try {
  const data = openSqlite("tavern.db")
  void preparePageSandbox().then(
    ({ preparePure, runCodeModeEffect }) => {
      served.resolve(
        standalone(data, {
          outside: { kind: "loopback" },
          page: true,
          preparePure,
          runCodeModeEffect,
          media: hostMediaCas(),
        }).handler,
      )
      void refresh(data)
    },
    (e) => {
      served.reject(e)
      showFailure("library", e)
    },
  )
} catch (e) {
  // a library this build cannot read (one a newer app has upgraded, say): every /api request fails with it, and the
  // client would draw an empty app over that. The player is told instead (failure.ts).
  served.reject(e)
  showFailure("library", e)
}
const mygo = (globalThis as { mygo?: LoopbackRuntime }).mygo
if (mygo) void serveLoopback(mygo, () => served.promise, location.href)
started()
