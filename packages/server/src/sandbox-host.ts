import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { prepareSandbox } from "@effect-tavern/runtime/src/sandbox/index.ts"

// From source and in `bun compile` (AOT), `import.meta.url` keeps `src/sandbox-host.ts`.
// In `bun build --compile` (JIT), modules flatten into `/$bunfs/root/<exe>` (`/~BUN/root/<exe>` on Windows),
// while the extra worker entrypoint keeps its root-relative path `src/sandbox-worker.ts`.
const flattened =
  (import.meta.url.includes("/$bunfs/") || import.meta.url.includes("/~BUN/")) && !import.meta.url.includes("/src/")
const workerUrl = flattened
  ? new URL("./src/sandbox-worker.ts", import.meta.url)
  : new URL("./sandbox-worker.ts", import.meta.url)

export async function prepareBunSandbox() {
  return prepareSandbox(await Bun.file(wasm).arrayBuffer(), {
    worker: () => new Worker(workerUrl, { type: "module" }),
  })
}
