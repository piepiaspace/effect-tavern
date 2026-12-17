// A Solid diagnostic is a defect, not a line in a log: the test that raises one fails, unless the clock raised it.
import assert from "node:assert/strict"
import { afterAll, afterEach } from "vite-plus/test"
import { CLOCKED } from "./clocked.ts"

const raised: string[] = []
for (const level of ["warn", "error"] as const) {
  const print = console[level]
  console[level] = (...args: unknown[]) => {
    const code = /^\[([A-Z]+(?:_[A-Z]+)+)\]/.exec(String(args[0]))?.[1]
    if (code && !(CLOCKED as readonly string[]).includes(code)) raised.push(String(args[0]))
    print.apply(console, args)
  }
}
const flush = () => assert.deepEqual(raised.splice(0), [])
afterEach(flush)
afterAll(flush)
