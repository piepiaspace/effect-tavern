import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { makeSignal } from "../src/pipeline/signal.ts"
import { prepareSandbox, SandboxError, type HostTools } from "../src/sandbox/index.ts"

const bytes = await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer()
const sandbox = await prepareSandbox(bytes)
const signal = () => new AbortController().signal

test("a warmed card function is synchronous and sees a fresh closure, input and seeded random stream on every fold", async () => {
  const source = [
    "let count = 0;",
    "export function derive(s: {score:number}) {",
    "  if (s.score < 0) { count = 99; throw new Error('invalid score'); }",
    "  s.score++; return [++count, s.score, Math.random()];",
    "}",
  ].join("\n")
  const derive = sandbox.preparePure(source)
  const state = { score: 20 }
  const first = derive("derive", [state], { seed: 8 })
  assert.ok(Array.isArray(first))
  assert.deepEqual(first.slice(0, 2), [1, 21])
  assert.equal(state.score, 20)
  assert.notDeepEqual(derive("derive", [state], { seed: 9 }), first)
  assert.throws(() => derive("derive", [{ score: -1 }]), /invalid score/)
  assert.deepEqual(derive("derive", [state], { seed: 8 }), first)
  assert.deepEqual((await prepareSandbox(bytes)).evalPure(source, "derive", [state], { seed: 8 }), first)
})

test("pure logic rejects async results, enforces its CPU and input limits, and can be called after failure", () => {
  assert.throws(() => sandbox.evalPure("async function derive(){return 1}", "derive", []), /JSON|synchronous/)
  assert.throws(() => sandbox.evalPure("function derive(){while(true){}}", "derive", []), /timed out/)
  assert.throws(() => sandbox.evalPure("function f(s){return s}", "f", ["水".repeat(100000)]), /byte limit/)
  assert.equal(sandbox.evalPure("function f(){return typeof host}", "f", []), "undefined")
})

for (const launcher of ["inline", "worker"] as const) {
  const run = (script: string, tools: HostTools = {}, policy = {}) =>
    sandbox.runCodeMode(script, tools, signal(), { launcher, ...policy })
  test(`${launcher} runs fenced TS, preserves line numbers, and bridges concurrent JSON calls on the host`, async () => {
    const source = [
      "\x60\x60\x60ts",
      "const ids: number[] = [1, 2];",
      "const xs = await Promise.all(ids.map(id => host.Lore.read_item(id)));",
      "console.info('read', ids); return xs;",
      "\x60\x60\x60",
    ].join("\n")
    const result = await run(source, { "lore.readItem": ([id]) => ({ id }) })
    assert.deepEqual(result.value, [{ id: 1 }, { id: 2 }])
    assert.deepEqual(result.console, ["read [1,2]"])
    assert.deepEqual(
      result.calls.map((c) => c.status),
      ["ok", "ok"],
    )
    await assert.rejects(
      run("console.log('first');\nthrow new Error('second');"),
      (e: unknown) => e instanceof SandboxError && e.message.includes("codemode.js:2") && e.console[0] === "first",
    )
  })
  test(`${launcher} enforces CPU limits on synchronous code and microtasks, detects stalls, caps stack and heap`, async () => {
    for (const source of ["while(true) {}", "while(true) await null"]) {
      await assert.rejects(run(source, {}, { cpuMs: 50 }), /timed out/)
    }
    await assert.rejects(run("await new Promise(() => {})"), /cannot settle/)
    await assert.rejects(run("function recur(){return recur()} return recur()"), /stack|recursion/i)
    await assert.rejects(
      run(
        "const xs=[]; for(let i=0;i<100000;i++) xs.push(new Array(100).fill(i)); return xs.length",
        {},
        { memoryBytes: 2 << 20 },
      ),
      /memory|alloc/i,
    )
    assert.equal((await run("return 7")).value, 7)
  })
  test(`${launcher} aborts unfinished host calls on return, error, wall timeout and a turn Stop`, async () => {
    for (const end of ["return 4", "throw Error('stop here')", "await blocked", "await blocked; return 4"]) {
      const turn = makeSignal()
      const ready = Promise.withResolvers<void>()
      let hostSignal: AbortSignal | undefined
      const task = sandbox.runCodeMode(
        `const blocked = host.wait(); ${end}`,
        {
          wait: (_args, sig) => {
            hostSignal = sig
            ready.resolve()
            return new Promise(() => {})
          },
        },
        turn.signal,
        { launcher, timeoutMs: end === "await blocked" ? 750 : 5000 },
      )
      if (end.startsWith("return")) assert.equal((await task).value, 4)
      else {
        const reason = end.startsWith("throw") ? /stop here/ : end.endsWith("4") ? /cancelled/ : /wall timeout/
        const rejected = assert.rejects(task, reason)
        await ready.promise
        if (end.endsWith("4")) turn.send({ kind: "stop" })
        await rejected
      }
      assert.equal(hostSignal?.aborted, true)
    }
  })
  test(`${launcher} enforces host and output budgets and exposes only the declared tools`, async () => {
    const result = await run(
      "return [typeof fetch, typeof process, typeof Bun, typeof Date, typeof WeakRef, Object.isFrozen(Object.prototype)]",
    )
    assert.deepEqual(result.value, ["undefined", "undefined", "undefined", "undefined", "undefined", true])
    const roll = "return Math.random()"
    assert.equal((await run(roll, {}, { seed: 5 })).value, (await run(roll, {}, { seed: 5 })).value)
    await assert.rejects(
      run("await host.decide(); return await host.decide()", { decide: () => true }, { maxDecisions: 1 }),
      /budget/,
    )
    await assert.rejects(run("return await host.lore.missing()", { "lore.read": () => null }), /Available: read/)
    await assert.rejects(
      run("return await host.lore.read()", { "lore.read": () => "水".repeat(500) }, { maxBytes: 256 }),
      /limit/,
    )
  })
}
