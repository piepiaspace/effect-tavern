// Bun's file loader embeds the WASM in a compiled executable. Include
// src/sandbox/worker.ts as a second entrypoint when compiling from packages/runtime.
import wasmAsset from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { prepareSandbox } from "./index.ts"

export async function prepareBunSandbox() {
  const embedded = Bun.embeddedFiles.length > 0
  return prepareSandbox(
    await Bun.file(wasmAsset).arrayBuffer(),
    embedded
      ? {
          worker: () => new Worker("./src/sandbox/worker.ts", { type: "module" }),
        }
      : {},
  )
}
