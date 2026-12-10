/// <reference types="bun" />
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { preparePureSync } from "../src/sandbox/index.ts"
import type { PureInvoker } from "../src/state-check.ts"

let cached: ((source: string) => PureInvoker) | undefined

/** Lazily compiles the shipped QuickJS WASM once on first card.logic use in Bun / Vite SSR hosts. */
export const bunPreparePure = (source: string): PureInvoker => {
  if (!cached) {
    const require = createRequire(import.meta.url)
    const bytes = readFileSync(require.resolve("quickjs-wasi/quickjs.wasm"))
    cached = preparePureSync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  }
  return cached(source)
}
