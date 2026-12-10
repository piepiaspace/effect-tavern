import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { prepareSandbox } from "@effect-tavern/runtime/src/sandbox/index.ts"

export async function preparePageSandbox() {
  const asset = await fetch(new URL(wasm, import.meta.url))
  if (!asset.ok) throw new Error(`Sandbox WASM: HTTP ${asset.status}`)
  return prepareSandbox(await asset.arrayBuffer(), {
    worker: () => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }),
  })
}
