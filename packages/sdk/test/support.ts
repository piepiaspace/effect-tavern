// What the SDK's tests share: the caller's sandbox made from the shipped QuickJS WebAssembly through the SDK's own
// `/sandbox`, and a refusal read off a call that throws or rejects.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { CapabilityError } from "@effect-tavern/sdk"
import { createSandbox } from "@effect-tavern/sdk/sandbox"

export const sandbox = await createSandbox(new Uint8Array(readFileSync(wasm)))

/** The `CapabilityError` a call refused with, thrown at once or rejected. */
export const refusal = async (call: Promise<unknown> | (() => unknown)) => {
  const e = await (async () => (typeof call === "function" ? call() : call))().then(
    () => assert.fail("expected a refusal"),
    (e: unknown) => e,
  )
  assert.ok(e instanceof CapabilityError, String(e))
  return e
}
