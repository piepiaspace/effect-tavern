/// <reference types="bun" />
import { readFileSync } from "node:fs"
import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { preparePureSync } from "../src/sandbox/index.ts"
import type { PureInvoker } from "../src/state-check.ts"

let cached: ((source: string) => PureInvoker) | undefined

/** Lazily compiles the shipped QuickJS WASM once on first card.logic use in Bun hosts and compiled binaries. */
export const bunPreparePure = (source: string): PureInvoker => {
  if (!cached) {
    const bytes = readFileSync(wasm)
    cached = preparePureSync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  }
  return cached(source)
}
