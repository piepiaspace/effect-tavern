/// <reference types="bun" />
import { readFileSync } from "node:fs"
import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { prepareSandboxSync, type RunCodeModeEffect } from "../src/sandbox/index.ts"
import type { PureInvoker } from "../src/state-check.ts"

let cached: ReturnType<typeof prepareSandboxSync> | undefined

/** Lazily compiles the shipped QuickJS WASM once on first sandbox use in Bun hosts and compiled binaries. */
export const bunSandbox = () => {
  if (!cached) {
    const bytes = readFileSync(wasm)
    cached = prepareSandboxSync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  }
  return cached
}

export const bunPreparePure = (source: string): PureInvoker => bunSandbox().preparePure(source)

export const bunRunCodeModeEffect: RunCodeModeEffect = (script, tools, signal, policy) =>
  bunSandbox().runCodeModeEffect(script, tools, signal, policy)
