import assert from "node:assert/strict"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import { makeSignal } from "../src/pipeline/signal.ts"
import { prepareSandbox, SandboxError, type HostTools } from "../src/sandbox/index.ts"
import { withPort, type Port } from "../src/sandbox/launcher.ts"
import { limits, OFFSTAGE } from "../src/sandbox/policy.ts"
import { prepareRealm } from "../src/sandbox/realm.ts"

const bytes = await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer()
const worker = () => new Worker(new URL("../src/sandbox/worker.ts", import.meta.url))
const sandbox = await prepareSandbox(bytes, { worker })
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
  assert.throws(() => sandbox.evalPure("export async function derive(){return 1}", "derive", []), /JSON|synchronous/)
  assert.throws(() => sandbox.evalPure("export function derive(){while(true){}}", "derive", []), /timed out/)
  assert.throws(() => sandbox.evalPure("export function f(s){return s}", "f", ["水".repeat(100000)]), /byte limit/)
  assert.equal(sandbox.evalPure("export function f(){return typeof host}", "f", []), "undefined")
})

test("pure calls select named module exports", () => {
  const select = sandbox.preparePure("const select = 2; export function f(){return select}")
  assert.equal(select("f", []), 2)
  assert.throws(() => select("Object", []), /Missing pure function/)
  assert.throws(() => sandbox.evalPure("function local(){}", "local", []), /Missing pure function/)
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
  test(`${launcher} preserves absent results and optional argument positions`, async () => {
    const tools: HostTools = {
      notebook: () => undefined,
      recent: (args) => {
        assert.deepEqual(args, [undefined, null, 1])
        return { next: "harbor", beats: undefined }
      },
    }
    const result = await run("console.log(await host.notebook()); return await host.recent(undefined, null, 1)", tools)
    assert.deepEqual(result.console, ["undefined"])
    assert.deepEqual(result.value, { next: "harbor" })
    assert.equal(
      (await run("try { await host.notebook(2n) } catch {} return await host.notebook()", tools)).value,
      undefined,
    )
    assert.equal((await run("console.log('only output')")).value, undefined)
    assert.equal((await run("return null")).value, null)
    assert.deepEqual((await run("return {a:undefined, list:[undefined]}")).value, { list: [null] })
  })
  test(`${launcher} settles concurrent successes and failures in issue order`, async () => {
    const first = Promise.withResolvers<number>()
    const result = await run(
      "const a=host.a().then(()=>console.log('first', Math.random())); const b=host.b().catch(()=>console.log('second', Math.random())); await Promise.all([a,b]);",
      {
        a: () => first.promise,
        b: () => {
          setTimeout(() => first.resolve(1), 20)
          throw Error("second")
        },
      },
      { seed: 9 },
    )
    const draws = sandbox.evalPure("export function draw(){return [Math.random(),Math.random()]}", "draw", [], {
      seed: 9,
    })
    assert.ok(Array.isArray(draws))
    assert.deepEqual(result.console, [`first ${draws[0]}`, `second ${draws[1]}`])
  })
  test(`${launcher} reports shadowed globals and suggests registered tools`, async () => {
    await assert.rejects(
      run("const console = console;"),
      (e: unknown) =>
        e instanceof SandboxError && /console.*rename/i.test(e.message) && !e.message.includes("bridge.js"),
    )
    assert.equal((await run("return Object.isFrozen(Object.getPrototypeOf(/a/[Symbol.matchAll]('')))")).value, true)
    const tools = { "lore.read": () => true }
    await assert.rejects(run("return await host.lore.reed()", tools), /Did you mean.*lore.read/)
    assert.equal((await run("return await host.lore_read()", tools)).value, true)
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
      run(
        "await host.decide(); return await host.decide()",
        { decide: { quota: "decision", run: () => true } },
        { maxDecisions: 1 },
      ),
      /budget/,
    )
    await assert.rejects(run("return await host.lore.missing()", { "lore.read": () => null }), /lore.read/)
    await assert.rejects(
      run("return await host.lore.read()", { "lore.read": () => "水".repeat(500) }, { maxBytes: 256 }),
      /limit/,
    )
  })
  test(`${launcher} supports structuredClone and common LLM wrapper idioms`, async () => {
    const tools: HostTools = { "state.get": () => ({ count: 2, nested: { ok: true } }) }
    assert.deepEqual(
      (await run("const s = structuredClone(await host.state.get()); s.count++; return s;", tools)).value,
      { count: 3, nested: { ok: true } },
    )
    assert.deepEqual(
      (await run("async () => { const s = await host.state.get(); s.count += 2; return s; }", tools)).value,
      { count: 4, nested: { ok: true } },
    )
    assert.deepEqual(
      (await run("(async () => { const s = await host.state.get(); s.count += 3; return s; })()", tools)).value,
      { count: 5, nested: { ok: true } },
    )
    assert.deepEqual(
      (await run("async function main() { const s = await host.state.get(); s.count += 4; return s; } main();", tools))
        .value,
      { count: 6, nested: { ok: true } },
    )
    assert.deepEqual((await run("const s = await host.state.get(); ({ total: s.count + 5 })", tools)).value, {
      total: 7,
    })
  })
}

test("worker admission is bounded across sandboxes and cancels queued calls without starting a worker", async () => {
  let started = 0
  const factory = () => {
    started++
    return worker()
  }
  const [one, two] = await Promise.all([
    prepareSandbox(bytes, { worker: factory }),
    prepareSandbox(bytes, { worker: factory }),
  ])
  const both = Promise.withResolvers<void>()
  const release = Promise.withResolvers<number>()
  let arrived = 0
  const hold = () => {
    if (++arrived === 2) both.resolve()
    return release.promise
  }
  const active = [one, two].map((s) => s.runCodeMode("return await host.hold()", { hold }, signal()))
  try {
    await both.promise
    const stop = new AbortController()
    const queued = one.runCodeMode("return 3", {}, stop.signal)
    stop.abort()
    await assert.rejects(queued, /cancelled/)
    await assert.rejects(one.runCodeMode("return 4", {}, signal(), { timeoutMs: 30 }), /wall timeout/)
    assert.equal(started, 2)
  } finally {
    release.resolve(1)
    await Promise.all(active)
  }
  assert.equal((await one.runCodeMode("return 5", {}, signal())).value, 5)
  assert.equal(started, 3)
})

test("aborts in-flight host tools before worker teardown and never posts replies to a terminating worker", async () => {
  for (const mode of ["cancel", "timeout"] as const) {
    const events: string[] = []
    let repliesAfterTerminate = 0
    const ready = Promise.withResolvers<void>()
    const finishTool = Promise.withResolvers<string>()
    let hostSignal: AbortSignal | undefined

    const wrappedWorker = () => {
      const real = worker()
      let terminated = false
      const origPostMessage = real.postMessage.bind(real)
      const origTerminate = real.terminate.bind(real)
      real.postMessage = ((msg: unknown, ...rest: unknown[]) => {
        if (terminated && typeof msg === "object" && msg !== null && (msg as { kind?: string }).kind === "reply") {
          repliesAfterTerminate++
        }
        return (origPostMessage as (...a: unknown[]) => void)(msg, ...rest)
      }) as typeof real.postMessage
      real.terminate = () => {
        terminated = true
        events.push(`terminate:aborted=${hostSignal?.aborted ?? false}`)
        finishTool.resolve("late-value")
        return origTerminate()
      }
      return real
    }

    const isolated = await prepareSandbox(bytes, { worker: wrappedWorker })
    const stop = new AbortController()
    const task = isolated.runCodeMode(
      "return await host.wait()",
      {
        wait: (_args, sig) => {
          hostSignal = sig
          sig.addEventListener("abort", () => events.push("abort"), { once: true })
          ready.resolve()
          return finishTool.promise
        },
      },
      stop.signal,
      { launcher: "worker", timeoutMs: mode === "timeout" ? 750 : 5000 },
    )

    // Caught before the tool is reached: the wall clock counts the worker's start, so a start slower than the timeout
    // ends the run before `ready`, and fails the assertions below rather than leaving the rejection unhandled.
    const rejected = assert.rejects(task, mode === "cancel" ? /cancelled/ : /wall timeout/)
    await Promise.race([ready.promise, rejected])
    if (mode === "cancel") stop.abort()
    await rejected
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(hostSignal?.aborted, true)
    assert.deepEqual(events, ["abort", "terminate:aborted=true"])
    assert.equal(repliesAfterTerminate, 0)
  }
})

test("withPort drops late reply calls once worker termination begins", async () => {
  const image = prepareRealm(new WebAssembly.Module(bytes), limits(OFFSTAGE, {}))
  let postedReplies = 0
  let capturedPort: Port | undefined
  const fakeWorker = {
    addEventListener: () => {},
    postMessage: (msg: { kind: string }) => {
      if (msg.kind === "reply") postedReplies++
    },
    terminate: () => {
      // Simulate a late reply arriving during worker teardown.
      capturedPort?.reply({ id: 1, ok: true, value: "late" })
    },
  } as unknown as Worker

  await Effect.runPromise(
    withPort(
      image,
      { source: "return 1", names: [], decisions: [], budget: limits(OFFSTAGE, {}) },
      () => {},
      () => fakeWorker,
      (port) => {
        capturedPort = port
        return Effect.void
      },
    ),
  )
  // Also verify calling reply after release completed is a no-op.
  capturedPort?.reply({ id: 2, ok: true, value: "after-close" })
  assert.equal(postedReplies, 0)
})
