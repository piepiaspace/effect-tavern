import { test } from "vite-plus/test"
// What a card's views fail at (src/frontend/faults.ts): each thing once, a frame's own gone with it.
import assert from "node:assert/strict"
import { registry } from "../src/atom.ts"
import { clearFaults, dismissFaults, faults, reportFault } from "../src/frontend/faults.ts"

const said = () => registry.get(faults).map((f) => `${f.view}: ${f.message}`)
const threw = (message: string, line = 1) => ({ kind: "runtime-error", viewId: "v", message, line }) as const

test("a view that fails every frame is listed once for each thing, and only so many", () => {
  const frame = Symbol("a")
  for (let i = 0; i < 3; i++) reportFault(frame, "店", threw("x is not a function"))
  reportFault(frame, "店", { kind: "contract-warn", viewId: "v", code: "unknown-media", message: "no portrait" })
  reportFault(frame, "店", { kind: "console", viewId: "v", level: "log", text: "hello" })
  assert.deepEqual(said(), ["店: x is not a function", "店: no portrait"])
  for (let i = 0; i < 100; i++) reportFault(frame, "店", threw(`e${i}`))
  assert.equal(said().length, 20)
  clearFaults(frame)
  assert.deepEqual(said(), [])
})

test("put away, the same failure is told again when it comes back", () => {
  const frame = Symbol("a")
  reportFault(frame, "店", threw("one"))
  dismissFaults()
  assert.deepEqual(said(), [])
  reportFault(frame, "店", threw("one"))
  assert.deepEqual(said(), ["店: one"])
  clearFaults(frame)
})

test("a frame gone takes its own and leaves another's", () => {
  const [a, b] = [Symbol("a"), Symbol("b")]
  reportFault(a, "甲", threw("one"))
  reportFault(b, "乙", threw("two"))
  clearFaults(a)
  assert.deepEqual(said(), ["乙: two"])
  clearFaults(b)
})
