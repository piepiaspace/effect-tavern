// A Solid diagnostic is a defect, not a line in a log: the test that raises one fails.
import assert from "node:assert/strict"
import { afterEach } from "vite-plus/test"

const raised: string[] = []
for (const level of ["warn", "error"] as const) {
  const print = console[level]
  console[level] = (...args: unknown[]) => {
    const code = /^\[[A-Z]+(?:_[A-Z]+)+\]/.exec(String(args[0]))
    if (code) raised.push(String(args[0]))
    print(...args)
  }
}
afterEach(() => assert.deepEqual(raised.splice(0), []))
