// The guest programs carry their helpers as source, never as a host function's own text: a binary built without
// function source (`bun build --compile --aot --no-compile-function-source`) reads every function as `[native code]`.
import assert from "node:assert/strict"
import { afterAll, beforeAll, test } from "vite-plus/test"
import { prepareSandbox } from "../src/sandbox/index.ts"

const bytes = await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer()
const own = Object.getOwnPropertyDescriptor(Function.prototype, "toString")!
beforeAll(() => {
  Function.prototype.toString = function () {
    return `function ${this.name}() { [native code] }`
  }
})
afterAll(() => {
  Object.defineProperty(Function.prototype, "toString", own)
})

test("card code and Code Mode run when no function's source can be read", async () => {
  const sandbox = await prepareSandbox(bytes)
  const pure = sandbox.preparePure(
    "export function derive(s: { n: number }) { return { n: s.n + 1, r: Math.random() } }",
  )
  const out = pure("derive", [{ n: 1 }], { seed: 3 }) as { n: number; r: number }
  assert.equal(out.n, 2)
  assert.ok(out.r >= 0 && out.r < 1)
  assert.throws(() => sandbox.evalPure("export function f() { return new Map() }", "f", []), /JSON/)
  const run = await sandbox.runCodeMode(
    "return await host.Echo.say(1)",
    { "echo.say": ([x]) => ({ x }) },
    new AbortController().signal,
    {
      launcher: "inline",
    },
  )
  assert.deepEqual(run.value, { x: 1 })
})
