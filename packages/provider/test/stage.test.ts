import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { TestClock } from "effect/testing"
import { MockLanguageModelV4 } from "ai/test"
import { Cause, Effect, Exit, Fiber, Schema } from "effect"
import type { Message, Model } from "../src/call.ts"
import { streamOf } from "../src/fake.ts"
import { ToolLoopError, type ToolLoopEvent, type ToolLoopOptions } from "../src/tool-events.ts"
import { drainToolLoop, runToolLoop } from "../src/tool-loop.ts"
import { loopTool } from "../src/tools.ts"

const input: Message[] = [{ role: "user", content: "Do the work." }]
const call = (id: string, name: string, args: unknown = {}) => ({
  type: "tool-call" as const,
  toolCallId: id,
  toolName: name,
  input: JSON.stringify(args),
})
const tokens = {
  inputTokens: { total: 3, noCache: 1, cacheRead: 1, cacheWrite: 1 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
}
type Request = Parameters<MockLanguageModelV4["doGenerate"]>[0]
type Response = Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>
const script = (steps: Array<Response["content"] | ((r: Request) => Promise<Response>)>) => {
  let n = 0
  const requests: Request[] = []
  const model: Model = {
    format: "openai-compatible",
    prefill: false,
    model: new MockLanguageModelV4({
      doStream: async (r) => {
        requests.push(r)
        const content = steps[n++]
        assert.ok(content, "unexpected extra generation")
        if (typeof content === "function") return streamOf(await content(r))
        return streamOf({
          content,
          usage: tokens,
          warnings: [],
          finishReason: {
            unified: content.some((p) => p.type === "tool-call") ? "tool-calls" : "stop",
            raw: undefined,
          },
        })
      },
    }),
  }
  return { model, requests }
}
const empty = Schema.Struct({})
/** RP's stage shape over the loop: a named completion tool. */
const loop = (m: Model, messages: Message[], o: ToolLoopOptions, onEvent?: (e: ToolLoopEvent) => void) =>
  drainToolLoop(runToolLoop(m, messages, o), onEvent)
const options = (): ToolLoopOptions => ({
  tools: { finish: loopTool(empty, "Finish", async () => ({ ok: true, value: "done" })) },
  completion: { tool: "finish" },
  budget: { maxSteps: 4 },
})
const run = (m: Model, o: ToolLoopOptions) => Effect.runPromise(loop(m, input, o))

test("Ordered execution, explicit completion in the same step, and immutable results", async () => {
  const { model, requests } = script([[call("a", "add", { n: 1 }), call("b", "add", { n: 2 }), call("f", "finish")]])
  const order: number[] = []
  const o = options()
  o.tools = {
    add: loopTool(Schema.Struct({ n: Schema.Int }), "Add", async ({ n }) => {
      await new Promise((resolve) => setTimeout(resolve, n === 1 ? 5 : 0))
      order.push(n)
      return { ok: true, value: order }
    }),
    finish: loopTool(empty, "Finish", async () => ({ ok: true, value: [...order] })),
  }
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  if (out.status === "completed") assert.deepEqual(out.value, [1, 2])
  assert.deepEqual(out.trace[0].calls[0].result, { ok: true, value: [1] })
  assert.equal(requests.length, 1)
  assert.deepEqual(out.usage, { input: 3, output: 2, cacheRead: 1, cacheWrite: 1 })
})

test("Tool diagnostics stay in the trace while subsequent model requests receive only the result", async () => {
  const { model, requests } = script([[call("inspect", "inspect")], [call("finish", "finish")]])
  const detail = { sandbox: { calls: ["private-host-call"], console: ["private-console"], decideUsage: 7 } }
  const o = options()
  o.tools = {
    ...o.tools,
    inspect: loopTool(empty, "Inspect", async () => ({ ok: true, value: "public-result", detail })),
  }
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  assert.deepEqual(out.trace[0].calls[0].result, { ok: true, value: "public-result", detail })
  const prompt = JSON.stringify(requests[1].prompt)
  assert.match(prompt, /public-result/)
  assert.doesNotMatch(prompt, /private-host-call|private-console|decideUsage|sandbox/)
})

// Duplicate IDs replay only within this attempt. Identical Effect execution starts with a fresh cache.
test("Duplicate IDs replay only within this attempt", async () => {
  const { model } = script([
    [call("a", "add")],
    [call("a", "add"), call("f", "finish")],
    [call("a", "add"), call("f", "finish")],
  ])
  let count = 0
  const o = options()
  o.tools = { ...o.tools, add: loopTool(empty, "Add", async () => ({ ok: true, value: ++count })) }
  const effect = loop(model, input, o)
  const first = await Effect.runPromise(effect)
  assert.equal(first.trace[1].calls[0].replayed, true)
  assert.equal(count, 1)
  await Effect.runPromise(effect)
  assert.equal(count, 2)
})

test("Schema and domain errors become native tool results; a failed batch cannot finish early", async () => {
  const { model, requests } = script([
    [call("bad", "write", { n: "wrong" }), call("f1", "finish")],
    [call("negative", "write", { n: -1 })],
    [call("good", "write", { n: 4 }), call("f2", "finish")],
  ])
  let count = 0
  const o = options()
  o.tools = {
    ...o.tools,
    write: loopTool(Schema.Struct({ n: Schema.Int }), "Write", async ({ n }) => {
      count++
      return n < 0 ? { ok: false, code: "negative", message: "Must be positive" } : { ok: true, value: n }
    }),
  }
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  assert.equal(count, 2) // invalid schema never reached the handler
  assert.equal(out.trace[0].calls[1].result.ok, false)
  assert.match(JSON.stringify(requests[1].prompt), /invalid_tool_call/)
  assert.match(JSON.stringify(requests[2].prompt), /negative/)
})

test("Completion closes companion calls before they can run", async () => {
  let finished = 0
  const { model } = script([[call("f", "finish"), call("a", "read")], [call("f2", "finish")]])
  const o = options()
  o.tools = {
    finish: loopTool(empty, "Finish", async () => ({ ok: true, value: ++finished })),
    read: loopTool(empty, "Read", async () => ({ ok: true, value: "x" })),
  }
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  assert.equal(finished, 1)
  assert.equal(out.trace.length, 1)
  assert.deepEqual(
    out.trace[0].calls.map((c) => c.status),
    ["completed", "aborted"],
  )
})

test("Unexpected tool failures abort before subsequent effects and expose the trace", async () => {
  let finished = false
  const { model } = script([[call("read", "read")], [call("boom", "write"), call("f", "finish")]])
  const o = options()
  o.tools = {
    read: loopTool(empty, "Read", async () => ({ ok: true, value: "evidence" })),
    write: loopTool(empty, "Write", async () => {
      throw new Error("storage unavailable")
    }),
    finish: loopTool(empty, "Finish", async () => {
      finished = true
      return { ok: true, value: "done" }
    }),
  }
  const err = await Effect.runPromise(Effect.flip(loop(model, input, o)))
  assert.ok(err instanceof ToolLoopError)
  assert.match(err.message, /storage unavailable/)
  assert.deepEqual(err.trace[0].calls[0].result, { ok: true, value: "evidence" })
  assert.equal(finished, false)
  assert.deepEqual(
    err.trace[1].calls.map((c) => c.status),
    ["aborted", "aborted"],
  )
})

test("A repeated ID with changed arguments is a protocol failure, never a second mutation", async () => {
  const { model } = script([[call("a", "read", { n: 1 })], [call("a", "read", { n: 2 })]])
  const o = options()
  o.tools = {
    ...o.tools,
    read: loopTool(Schema.Struct({ n: Schema.Int }), "Read", async () => ({ ok: true, value: 0 })),
  }
  await assert.rejects(run(model, o), /reused with different input/)
})

test("Natural text completes read-only stages, never an explicit-finish stage", async () => {
  const { model } = script([[{ type: "text", text: "done" }]])
  assert.equal((await run(model, { ...options(), completion: { text: true } })).status, "completed")
  const unfinished = script([[{ type: "text", text: "done" }]])
  const out = await run(unfinished.model, { ...options(), budget: { maxSteps: 1 } })
  assert.equal(out.status, "budget_exhausted")
})

test("Stage cumulative output budget stops execution without clamping requests; no hidden model retries", async () => {
  const { model, requests } = script([[call("a", "read")], [call("b", "read")]])
  const o = options()
  o.tools = { ...o.tools, read: loopTool(empty, "Read", async () => ({ ok: true, value: 0 })) }
  o.budget = { maxSteps: 5, maxOutputTokens: 8, maxTotalOutputTokens: 3 }
  const out = await run(model, o)
  assert.equal(out.status, "budget_exhausted")
  if (out.status === "budget_exhausted") assert.equal(out.reason, "output_tokens")
  assert.deepEqual(
    requests.map((r) => r.maxOutputTokens),
    [8, 8],
  )
})

test("Truncated generations never execute even an otherwise parseable mutation", async () => {
  let executed = false
  const { model } = script([
    async () => ({
      content: [call("a", "write")],
      usage: tokens,
      warnings: [],
      finishReason: { unified: "length", raw: undefined },
    }),
  ])
  const o = options()
  o.tools = {
    ...o.tools,
    write: loopTool(empty, "Write", async () => {
      executed = true
      return { ok: true, value: 0 }
    }),
  }
  assert.equal((await run(model, o)).status, "budget_exhausted")
  assert.equal(executed, false)
})

it.effect.each([
  { slow: "the model call", stepTimeoutMs: 60_000, timeoutMs: 90_000 },
  { slow: "a tool", stepTimeoutMs: 60_000, timeoutMs: 90_000 },
  { slow: "a tool", stepTimeoutMs: 90_000, timeoutMs: 60_000 },
])(
  "a timeout ends $slow on the deadline, aborts it, and never finishes a late attempt",
  ({ slow: what, stepTimeoutMs, timeoutMs }) =>
    Effect.gen(function* () {
      const slowTool = what === "a tool"
      let aborted = false
      const entered = Promise.withResolvers<void>()
      const slow = (signal: AbortSignal) =>
        new Promise<never>((_, reject) => {
          entered.resolve()
          signal.addEventListener(
            "abort",
            () => {
              aborted = true
              reject(signal.reason)
            },
            { once: true },
          )
        })
      const { model } = script(
        slowTool ? [[call("s", "slow"), call("f", "finish")]] : [async (r) => slow(r.abortSignal!)],
      )
      const o = options()
      o.budget = { maxSteps: 3, timeoutMs, stepTimeoutMs }
      o.tools = { ...o.tools, slow: loopTool(empty, "Slow", async (_, c) => slow(c.signal)) }
      const fiber = yield* loop(model, input, o).pipe(Effect.forkChild)
      yield* Effect.promise(() => entered.promise)
      yield* TestClock.adjust(59_999)
      assert.equal(aborted, false)
      yield* TestClock.adjust(1)
      const out = yield* Fiber.join(fiber)
      assert.equal(out.status, "budget_exhausted")
      if (out.status === "budget_exhausted") assert.equal(out.reason, "timeout")
      assert.equal(aborted, true)
    }),
)

// A tool may ignore abort and return after the deadline. The trace and the emitted end are already final.
it.effect("a tool that ignores abort and returns late changes nothing", () =>
  Effect.gen(function* () {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: ToolLoopEvent[] = []
    const { model } = script([[call("f", "finish")]])
    const o = options()
    o.budget.timeoutMs = 1000
    o.tools = {
      finish: loopTool(empty, "Finish", async () => {
        entered.resolve()
        await release.promise
        return { ok: true, value: "late" }
      }),
    }
    const fiber = yield* loop(model, input, o, (event) => events.push(event)).pipe(Effect.forkChild)
    yield* Effect.promise(() => entered.promise)
    yield* TestClock.adjust(1000)
    const out = yield* Fiber.join(fiber)
    release.resolve()
    yield* Effect.promise(() => Bun.sleep(0))
    assert.equal(out.status, "budget_exhausted")
    if (out.status === "budget_exhausted") assert.equal(out.reason, "timeout")
    // the call it cut is closed unrun, and nothing after the deadline is told
    assert.deepEqual(
      out.trace[0].calls.map((c) => [c.status, c.result.ok]),
      [["aborted", false]],
    )
    assert.deepEqual(
      events.map((e) => (e.kind === "done" ? e.outcome.status : e.kind)),
      [
        "step-start",
        "tool-input",
        "tool-input-delta",
        "tool-call",
        "step-end",
        "tool-start",
        "tool-end",
        "budget_exhausted",
      ],
    )
  }),
)

test("Effect interruption remains interruption: it aborts fetch and tells no outcome", async () => {
  let entered!: () => void
  const ready = new Promise<void>((resolve) => {
    entered = resolve
  })
  const events: ToolLoopEvent[] = []
  let aborted = false
  const { model } = script([
    async (r) =>
      new Promise<never>((_, reject) => {
        r.abortSignal!.addEventListener(
          "abort",
          () => {
            aborted = true
            reject(r.abortSignal!.reason)
          },
          { once: true },
        )
        entered()
      }),
  ])
  const fiber = Effect.runFork(loop(model, input, options(), (e) => events.push(e)))
  await ready
  await Effect.runPromise(Fiber.interrupt(fiber))
  const exit = await Effect.runPromise(Fiber.await(fiber))
  assert.ok(Exit.isFailure(exit) && exit.cause.reasons.some(Cause.isInterruptReason))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(aborted, true)
  assert.ok(events.some((e) => e.kind === "step-start"))
  assert.ok(!events.some((e) => e.kind === "done"))
})

test("Configuration errors carry a typed stage error before making a request", async () => {
  const { model, requests } = script([])
  const err = await Effect.runPromise(Effect.flip(loop(model, input, { ...options(), budget: { maxSteps: 0 } })))
  assert.ok(err instanceof ToolLoopError)
  assert.match(err.message, /maxSteps/)
  assert.equal(requests.length, 0)
})

test("Unsupported native tooling is rejected locally, without falling back to JSON", async () => {
  const { model, requests } = script([])
  await assert.rejects(run({ ...model, tools: false }, options()), /no native tool calling/)
  assert.equal(requests.length, 0)
})

test("Unknown names and malformed arguments return repairable errors without executing handlers", async () => {
  const { model, requests } = script([
    [call("unknown", "not_declared")],
    [{ ...call("malformed", "finish"), input: "{bad" }],
    [call("correct", "finish")],
  ])
  const out = await run(model, options())
  assert.equal(out.status, "completed")
  assert.match(JSON.stringify(requests[1].prompt), /invalid_tool_call/)
  assert.match(JSON.stringify(requests[2].prompt), /invalid_tool_call/)
})

test("Preserve signed reasoning metadata across tool steps even when historical reasoningBack is disabled", async () => {
  const { model, requests } = script([
    [
      { type: "reasoning", text: "need evidence", providerMetadata: { anthropic: { signature: "signed" } } },
      call("a", "read"),
    ],
    [call("f", "finish")],
  ])
  const o = options()
  o.tools = { ...o.tools, read: loopTool(empty, "Read", async () => ({ ok: true, value: "evidence" })) }
  await run({ ...model, reasoningBack: false }, o)
  const assistant = requests[1].prompt.find((m) => m.role === "assistant")
  assert.ok(assistant && assistant.role === "assistant")
  assert.ok(
    assistant.content.some((p) => p.type === "reasoning" && p.providerOptions?.anthropic?.signature === "signed"),
  )
})

test("a successful probe continues and a valid commit closes on the same tool call", async () => {
  const o: ToolLoopOptions = {
    tools: {
      run_code: loopTool(Schema.Struct({ kind: Schema.String }), "Inspect or commit", async ({ kind }) => ({
        ok: true,
        value: kind,
      })),
    },
    completion: { tool: "run_code", when: (value) => value === "commit" },
    budget: { maxSteps: 3 },
  }
  for (const rounds of [["commit"], ["inspect", "commit"]]) {
    const { model, requests } = script(rounds.map((kind, i) => [call(String(i), "run_code", { kind })]))
    const out = await run(model, o)
    assert.equal(out.status, "completed")
    assert.equal(requests.length, rounds.length)
    if (rounds.length === 2) assert.match(JSON.stringify(requests[1].prompt), /inspect/)
  }
  const { model, requests } = script([
    [call("0", "run_code", { kind: "inspect" }), call("1", "run_code", { kind: "commit" })],
  ])
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  assert.equal(requests.length, 1)
  assert.equal(out.trace[0].calls.length, 2)
  assert.equal(out.trace[0].calls[0].result.ok, true)

  const committed = script([
    [call("commit-first", "run_code", { kind: "commit" }), call("ignored", "run_code", { kind: "inspect" })],
  ])
  const closed = await run(committed.model, o)
  assert.equal(closed.status, "completed")
  assert.equal(committed.requests.length, 1)
  // the call after the commit never runs: it closes unrun
  assert.deepEqual(
    closed.trace[0].calls.map((c) => [c.toolCallId, c.status]),
    [
      ["commit-first", "completed"],
      ["ignored", "aborted"],
    ],
  )
})

test("reasoning is reported in full but consumes no visible budget or implicit request limit", async () => {
  const { model, requests } = script([
    async () => ({
      content: [{ type: "text", text: "wait" }],
      usage: { ...tokens, outputTokens: { total: 9001, reasoning: 9000, text: 1 } },
      warnings: [],
      finishReason: { unified: "stop", raw: undefined },
    }),
    [call("bad", "unknown")],
    [call("probe", "read"), call("ok", "finish")],
  ])
  const o = options()
  const seen: number[][] = []
  const tool = loopTool(empty, "Read", async (_, ctx) => {
    seen.push([ctx.step, ctx.maxSteps!])
    return { ok: true, value: "ok" }
  })
  o.tools = { read: tool, finish: tool }
  o.budget.maxTotalOutputTokens = 5
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  assert.deepEqual(seen, [
    [2, 4],
    [2, 4],
  ])
  assert.deepEqual(
    requests.map((r) => r.maxOutputTokens),
    [undefined, undefined, undefined],
  )
  assert.equal(out.usage.output, 9005)
  assert.equal(out.usage.reasoning, 9000)
})

test("the last request keeps every tool and the automatic choice, says its probes will not run, and refuses one", async () => {
  for (const finish of [true, false]) {
    let probes = 0
    const { model, requests } = script([[call("p", "inspect")], [call("last", finish ? "settle" : "inspect")]])
    const out = await run(model, {
      tools: {
        inspect: { ...loopTool(empty, "read", async () => ({ ok: true, value: ++probes })), probe: true },
        settle: loopTool(empty, "settle", async () => ({ ok: true, value: "done" })),
      },
      completion: { tool: "settle" },
      budget: { maxSteps: 2 },
    })
    assert.deepEqual(
      requests.map((r) => [r.tools?.map((t) => t.name), r.toolChoice?.type]),
      [
        [["inspect", "settle"], "auto"],
        [["inspect", "settle"], "auto"],
      ],
    )
    // the closing words are the last request's own, after everything the first one sent
    assert.doesNotMatch(JSON.stringify(requests[0].prompt), /last step/)
    assert.match(JSON.stringify(requests[1].prompt.at(-1)), /last step: inspect will not run.*Call settle/)
    assert.equal(probes, 1)
    if (finish) assert.equal(out.status, "completed")
    else {
      assert.deepEqual(out.status === "budget_exhausted" && out.reason, "steps")
      assert.deepEqual(out.trace[1].calls[0].result, {
        ok: false,
        code: "last_step",
        message: "inspect does not run on the last step: nothing reads its result.",
      })
    }
  }
  // a loop of one step is its own last; a text completion is told to answer
  let probes = 0
  const { model, requests } = script([[call("only", "inspect")]])
  const out = await run(model, {
    tools: { inspect: { ...loopTool(empty, "read", async () => ({ ok: true, value: ++probes })), probe: true } },
    completion: { text: true },
    budget: { maxSteps: 1 },
  })
  assert.match(JSON.stringify(requests[0].prompt.at(-1)), /last step: inspect will not run.*Answer in text/)
  assert.equal(probes, 0)
  assert.equal(out.status, "budget_exhausted")
})

test("a probe refused on the last step does not block the completion called after it", async () => {
  const { model } = script([[call("p", "inspect")], [call("late", "inspect"), call("last", "settle")]])
  const out = await run(model, {
    tools: {
      inspect: { ...loopTool(empty, "read", async () => ({ ok: true, value: 1 })), probe: true },
      settle: loopTool(empty, "settle", async () => ({ ok: true, value: "done" })),
    },
    completion: { tool: "settle" },
    budget: { maxSteps: 2 },
  })
  // the probe wrote nothing and nobody would have read it: the work the completion settles is whole without it
  assert.equal(out.status, "completed")
  assert.equal(out.trace[1].calls[0].result.ok, false)
})

it.effect("a new step gets a fresh timeout without resetting the whole deadline", () =>
  Effect.gen(function* () {
    const waits = [0, 1].map(() => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }))
    const { model } = script([[call("a", "read")], [call("b", "finish")]])
    const tool = loopTool(empty, "read", async (_, ctx) => {
      const w = waits[ctx.step]
      w.entered.resolve()
      await w.release.promise
      return { ok: true, value: ctx.step }
    })
    const fiber = yield* loop(model, input, {
      tools: { read: tool, finish: tool },
      completion: { tool: "finish" },
      budget: { maxSteps: 2, stepTimeoutMs: 60000, timeoutMs: 90000 },
    }).pipe(Effect.forkChild)
    yield* Effect.promise(() => waits[0].entered.promise)
    yield* TestClock.adjust(50000)
    waits[0].release.resolve()
    yield* Effect.promise(() => waits[1].entered.promise)
    yield* TestClock.adjust(39999)
    assert.equal(fiber.pollUnsafe(), undefined)
    yield* TestClock.adjust(1)
    const result = yield* Fiber.join(fiber)
    waits[1].release.resolve()
    assert.equal(result.status, "budget_exhausted")
    if (result.status === "budget_exhausted") assert.equal(result.reason, "timeout")
    assert.equal(result.trace.length, 2)
  }),
)
