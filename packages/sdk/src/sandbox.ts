// The QuickJS sandbox a card's code runs in (`card.logic`, and Code Mode off-stage), from the QuickJS WebAssembly the
// caller loads: `quickjs-wasi/quickjs.wasm` read as bytes (a file in Bun or Node, a fetched asset in a browser). The
// only subpath that carries QuickJS; every other takes the sandbox it makes.
import { prepareSandbox } from "@effect-tavern/runtime/src/sandbox/index.ts"
import type { Sandbox } from "./run.ts"

export type { Sandbox } from "./run.ts"

/** A sandbox over the QuickJS WebAssembly; `worker` makes the Worker Code Mode may run in (inline when absent). */
export const createSandbox = async (
  wasm: Uint8Array<ArrayBuffer> | ArrayBuffer,
  options: { readonly worker?: () => Worker } = {},
): Promise<Sandbox> => {
  const { preparePure, runCodeModeEffect } = await prepareSandbox(
    wasm,
    options.worker ? { worker: options.worker } : {},
  )
  return { preparePure, runCodeMode: runCodeModeEffect }
}
