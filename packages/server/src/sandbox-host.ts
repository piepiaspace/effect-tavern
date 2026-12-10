import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { prepareSandbox } from "@effect-tavern/runtime/src/sandbox/index.ts"
import { sandboxWorkerSource } from "./sandbox-worker-source.ts" with { type: "macro" }

const source = sandboxWorkerSource()
function worker() {
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
  try {
    const instance = new Worker(url, { type: "module" })
    instance.addEventListener("close", () => URL.revokeObjectURL(url), { once: true })
    return instance
  } catch (cause) {
    URL.revokeObjectURL(url)
    throw cause
  }
}

export async function prepareBunSandbox() {
  return prepareSandbox(await Bun.file(wasm).arrayBuffer(), { worker })
}
