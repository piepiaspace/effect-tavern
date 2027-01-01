// Migrated stage execution contract suite: drives AgentCore (`runAgent` + `providerStep`) directly.
import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { TestClock } from "effect/testing"
import { Cause, Effect, Exit, Fiber, Schema } from "effect"
import type { CallOptions, Message, Model } from "@effect-tavern/provider/src/call.ts"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider/src/fake.ts"
import type { LoopStep, ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import { loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import { providerStep, runAgent, type AgentEvent, type CompletionContract } from "../src/agent-core/index.ts"
import { agentTools, foldAgentEvent } from "../src/pipeline/agent-call.ts"

const input: Message[] = [{ role: "user", content: "Do the work." }]
const call = (id: string, name: string, args: unknown = {}, rawInput?: string) => ({
  id,
  name,
  input: args,
  ...(rawInput !== undefined && { rawInput }),
})
const calls = (...toolCalls: ReturnType<typeof call>[]): FakeReply => ({ text: "", toolCalls })
const defaultUsage = { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 }
const script = (steps: Array<FakeReply | ((r: FakeCall) => Promise<FakeReply>)>) => {
  let n = 0
  const requests: FakeCall[] = []
  const model = fake(async (r) => {
    requests.push(r)
    const next = steps[n++]
    assert.ok(next, "unexpected extra generation")
    if (typeof next === "function") return next(r)
    return { usage: defaultUsage, ...next }
  })
  return { model, requests }
}
const empty = Schema.Struct({})

interface Spec {
  tools: Record<string, LoopTool>
  completion?: CompletionContract
  budget: ToolLoopBudget
  call?: CallOptions
}

const drive = (model: Model, messages: Message[], spec: Spec, onEvent?: (e: AgentEvent) => void) =>
  Effect.suspend(() => {
    const trace: LoopStep[] = []
    const toolStarted = new Map<string, number>()
    const stepStarted = new Map<number, number>()
    return runAgent({
      snapshot: {
        task: "stage",
        model,
        messages,
        tools: agentTools(spec.tools),
        call: spec.call ?? {},
        cacheKey: {
          toolChoice: "auto",
          ...(spec.budget.maxOutputTokens !== undefined && { maxOutputTokens: spec.budget.maxOutputTokens }),
          ...(spec.call?.effort !== undefined && { effort: spec.call.effort }),
        },
        completion: spec.completion ?? {
          kind: "tool",
          tool: "finish",
          explorationSteps: Math.max(0, (spec.budget.maxSteps ?? 4) - 1),
        },
        budget: spec.budget,
      },
      step: providerStep,
      llmFirstChunkMs: 120_000,
      onEvent: (event) => {
        foldAgentEvent(event, trace, [], toolStarted, stepStarted)
        onEvent?.(event)
      },
    }).pipe(
      Effect.map((outcome) => ({ ...outcome, trace })),
      Effect.mapError((cause) => ({ cause, trace })),
    )
  })

const options = (): Spec => ({
  tools: { finish: loopTool(empty, "Finish", async () => ({ ok: true, value: "done" })) },
  completion: { kind: "tool", tool: "finish", explorationSteps: 3 },
  budget: { maxSteps: 4 },
})
const run = (m: Model, o: Spec) => Effect.runPromise(drive(m, input, o))

test("Ordered execution, explicit completion in the same step, and immutable results", async () => {
  const { model, requests } = script([
    calls(call("a", "add", { n: 1 }), call("b", "add", { n: 2 }), call("f", "finish")),
  ])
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
  const { model, requests } = script([calls(call("inspect", "inspect")), calls(call("finish", "finish"))])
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

test("Duplicate IDs replay only within this attempt", async () => {
  const { model } = script([
    calls(call("a", "add")),
    calls(call("a", "add"), call("f", "finish")),
    calls(call("a", "add"), call("f", "finish")),
  ])
  let count = 0
  const o = options()
  o.tools = { ...o.tools, add: loopTool(empty, "Add", async () => ({ ok: true, value: ++count })) }
  const effect = drive(model, input, o)
  const first = await Effect.runPromise(effect)
  assert.equal(first.trace[1].calls[0].replayed, true)
  assert.equal(count, 1)
  await Effect.runPromise(effect)
  assert.equal(count, 2)
})

test("Schema and domain errors become native tool results; a failed batch cannot finish early", async () => {
  const { model, requests } = script([
    calls(call("bad", "write", { n: "wrong" }), call("f1", "finish")),
    calls(call("negative", "write", { n: -1 })),
    calls(call("good", "write", { n: 4 }), call("f2", "finish")),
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
  assert.equal(count, 2)
  assert.equal(out.trace[0].calls[1].result.ok, false)
  assert.equal(!out.trace[0].calls[1].result.ok && out.trace[0].calls[1].result.code, "completion_blocked")
  // Verify invalid tool call did NOT produce duplicate tool-result messages in step 1 prompt!
  const toolMsgs = requests[1].prompt.filter((m) => m.role === "tool")
  const badResults = toolMsgs.flatMap((m) =>
    Array.isArray(m.content) ? m.content.filter((p) => p.type === "tool-result" && p.toolCallId === "bad") : [],
  )
  assert.equal(badResults.length, 1)
  assert.match(JSON.stringify(requests[1].prompt), /invalid_tool_call/)
  assert.match(JSON.stringify(requests[2].prompt), /negative/)
})

test("Completion closes companion calls before they can run", async () => {
  let finished = 0
  const { model } = script([calls(call("f", "finish"), call("a", "read")), calls(call("f2", "finish"))])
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
  const { model } = script([calls(call("read", "read")), calls(call("boom", "write"), call("f", "finish"))])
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
  const err = await Effect.runPromise(Effect.flip(drive(model, input, o)))
  assert.match(String(err.cause), /storage unavailable/)
  assert.deepEqual(err.trace[0].calls[0].result, { ok: true, value: "evidence" })
  assert.equal(finished, false)
  assert.deepEqual(
    err.trace[1].calls.map((c) => c.status),
    ["aborted", "aborted"],
  )
})

test("A repeated ID with changed arguments is a protocol failure, never a second mutation", async () => {
  const { model } = script([calls(call("a", "read", { n: 1 })), calls(call("a", "read", { n: 2 }))])
  const o = options()
  o.tools = {
    ...o.tools,
    read: loopTool(Schema.Struct({ n: Schema.Int }), "Read", async () => ({ ok: true, value: 0 })),
  }
  const err = await Effect.runPromise(Effect.flip(drive(model, input, o)))
  assert.match(String(err.cause), /reused with different input/)
})

test("Natural text completes read-only stages, never an explicit-finish stage", async () => {
  const { model } = script([{ text: "done" }])
  assert.equal((await run(model, { ...options(), completion: { kind: "text" } })).status, "completed")
  const unfinished = script([{ text: "done" }])
  const out = await run(unfinished.model, {
    ...options(),
    completion: { kind: "tool", tool: "finish", explorationSteps: 0 },
    budget: { maxSteps: 1 },
  })
  assert.equal(out.status, "did_not_commit")
})

test("Stage cumulative output budget stops execution without clamping requests; no hidden model retries", async () => {
  const { model, requests } = script([calls(call("a", "read")), calls(call("b", "read"))])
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
  const { model } = script([{ text: "", cut: true, toolCalls: [call("a", "write")] }, calls(call("f", "finish"))])
  const o = options()
  o.tools = {
    ...o.tools,
    write: loopTool(empty, "Write", async () => {
      executed = true
      return { ok: true, value: 0 }
    }),
  }
  const out = await run(model, o)
  assert.equal(executed, false)
  assert.equal(out.status, "completed")
  assert.equal(!out.trace[0].calls[0].result.ok && out.trace[0].calls[0].result.code, "arguments_truncated")
})

it.effect.each([
  { slow: "the model call", stepTimeoutMs: 60_000, maxActiveComputeMs: 90_000 },
  { slow: "a tool", stepTimeoutMs: 60_000, maxActiveComputeMs: 90_000 },
  { slow: "a tool", stepTimeoutMs: 90_000, maxActiveComputeMs: 60_000 },
])(
  "a timeout ends $slow on the deadline, aborts it, and never finishes a late attempt",
  ({ slow: what, stepTimeoutMs, maxActiveComputeMs }) =>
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
        slowTool ? [calls(call("s", "slow"), call("f", "finish"))] : [async (r) => slow(r.abortSignal!)],
      )
      const o = options()
      o.budget = { maxSteps: 3, maxActiveComputeMs, stepTimeoutMs }
      o.tools = { ...o.tools, slow: loopTool(empty, "Slow", async (_, c) => slow(c.signal)) }
      const fiber = yield* drive(model, input, o).pipe(Effect.forkChild)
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

it.effect("a tool that ignores abort and returns late changes nothing", () =>
  Effect.gen(function* () {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const events: AgentEvent[] = []
    const { model } = script([calls(call("f", "finish"))])
    const o = options()
    o.budget.maxActiveComputeMs = 1000
    o.tools = {
      finish: loopTool(empty, "Finish", async () => {
        entered.resolve()
        await release.promise
        return { ok: true, value: "late" }
      }),
    }
    const fiber = yield* drive(model, input, o, (event) => events.push(event)).pipe(Effect.forkChild)
    yield* Effect.promise(() => entered.promise)
    yield* TestClock.adjust(1000)
    const out = yield* Fiber.join(fiber)
    release.resolve()
    yield* Effect.promise(() => Bun.sleep(0))
    assert.equal(out.status, "budget_exhausted")
    if (out.status === "budget_exhausted") assert.equal(out.reason, "timeout")
    assert.deepEqual(
      out.trace[0].calls.map((c) => [c.status, c.result.ok]),
      [["aborted", false]],
    )
    assert.deepEqual(
      events.map((e) => e.kind),
      ["step-start", "tool-input", "tool-input-delta", "tool-call", "step-end", "tool-start", "tool-end"],
    )
  }),
)

test("Effect interruption remains interruption: it aborts fetch and tells no outcome", async () => {
  let entered!: () => void
  const ready = new Promise<void>((resolve) => {
    entered = resolve
  })
  const events: AgentEvent[] = []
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
  const fiber = Effect.runFork(drive(model, input, options(), (e) => events.push(e)))
  await ready
  await Effect.runPromise(Fiber.interrupt(fiber))
  const exit = await Effect.runPromise(Fiber.await(fiber))
  assert.ok(Exit.isFailure(exit) && exit.cause.reasons.some(Cause.isInterruptReason))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(aborted, true)
  assert.ok(events.some((e) => e.kind === "step-start"))
})

test("Configuration errors fail before making a request", async () => {
  const { model, requests } = script([])
  const err = await Effect.runPromise(Effect.flip(drive(model, input, { ...options(), budget: { maxSteps: 0 } })))
  assert.match(String(err.cause), /maxSteps/)
  assert.equal(requests.length, 0)
})

test("Unsupported native tooling is rejected locally, without falling back to JSON", async () => {
  const { model, requests } = script([])
  const err = await Effect.runPromise(Effect.flip(drive({ ...model, tools: false }, input, options())))
  assert.match(String(err.cause), /no native tool calling/)
  assert.equal(requests.length, 0)
})

test("Unknown names and malformed arguments return repairable errors without executing handlers", async () => {
  const { model, requests } = script([
    calls(call("unknown", "not_declared")),
    calls(call("malformed", "finish", {}, "{bad")),
    calls(call("correct", "finish")),
  ])
  const out = await run(model, options())
  assert.equal(out.status, "completed")
  assert.match(JSON.stringify(requests[1].prompt), /invalid_tool_call/)
  assert.match(JSON.stringify(requests[2].prompt), /invalid_tool_call/)
})

test("Preserve signed reasoning metadata across tool steps even when historical reasoningBack is disabled", async () => {
  const { model, requests } = script([
    {
      text: "",
      reasoning: "need evidence",
      reasoningMetadata: { anthropic: { signature: "signed" } },
      toolCalls: [call("a", "read")],
    },
    calls(call("f", "finish")),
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
  const o: Spec = {
    tools: {
      run_code: loopTool(Schema.Struct({ kind: Schema.String }), "Inspect or commit", async ({ kind }) => ({
        ok: true,
        value: kind,
      })),
    },
    completion: {
      kind: "tool",
      tool: "run_code",
      explorationSteps: 2,
      isComplete: (r): r is Extract<typeof r, { ok: true }> => r.ok && r.value === "commit",
    },
    budget: { maxSteps: 3 },
  }
  for (const rounds of [["commit"], ["inspect", "commit"]]) {
    const { model, requests } = script(rounds.map((kind, i) => calls(call(String(i), "run_code", { kind }))))
    const out = await run(model, o)
    assert.equal(out.status, "completed")
    assert.equal(requests.length, rounds.length)
    if (rounds.length === 2) assert.match(JSON.stringify(requests[1].prompt), /inspect/)
  }
  const { model, requests } = script([
    calls(call("0", "run_code", { kind: "inspect" }), call("1", "run_code", { kind: "commit" })),
  ])
  const out = await run(model, o)
  assert.equal(out.status, "completed")
  assert.equal(requests.length, 1)
  assert.equal(out.trace[0].calls.length, 2)
  assert.equal(out.trace[0].calls[0].result.ok, true)

  const committed = script([
    calls(call("commit-first", "run_code", { kind: "commit" }), call("ignored", "run_code", { kind: "inspect" })),
  ])
  const closed = await run(committed.model, o)
  assert.equal(closed.status, "completed")
  assert.equal(committed.requests.length, 1)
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
    { text: "wait", usage: { input: 1, output: 9001, reasoning: 9000, cacheRead: 1, cacheWrite: 1 } },
    calls(call("bad", "unknown")),
    calls(call("probe", "read"), call("ok", "finish")),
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
    const { model, requests } = script([
      calls(call("p", "inspect")),
      calls(call("last", finish ? "settle" : "inspect")),
    ])
    const out = await run(model, {
      tools: {
        inspect: { ...loopTool(empty, "read", async () => ({ ok: true, value: ++probes })), probe: true },
        settle: loopTool(empty, "settle", async () => ({ ok: true, value: "done" })),
      },
      completion: { kind: "tool", tool: "settle", explorationSteps: 1 },
      budget: { maxSteps: 2 },
    })
    assert.deepEqual(
      requests.map((r) => [r.tools?.map((t) => t.name), r.toolChoice?.type]),
      [
        [["inspect", "settle"], "auto"],
        [["inspect", "settle"], "auto"],
      ],
    )
    assert.doesNotMatch(JSON.stringify(requests[0].prompt), /last step/)
    assert.match(JSON.stringify(requests[1].prompt.at(-1)), /last step: inspect will not run.*Call settle/)
    assert.equal(probes, 1)
    if (finish) assert.equal(out.status, "completed")
    else {
      assert.equal(out.status, "did_not_commit")
      assert.deepEqual(out.trace[1].calls[0].result, {
        ok: false,
        code: "last_step",
        message: "inspect does not run on the last step: nothing reads its result.",
      })
    }
  }
  let probes = 0
  const { model, requests } = script([calls(call("only", "inspect"))])
  const out = await run(model, {
    tools: { inspect: { ...loopTool(empty, "read", async () => ({ ok: true, value: ++probes })), probe: true } },
    completion: { kind: "text" },
    budget: { maxSteps: 1 },
  })
  assert.match(JSON.stringify(requests[0].prompt.at(-1)), /last step: inspect will not run.*Answer in text/)
  assert.equal(probes, 0)
  assert.equal(out.status, "budget_exhausted")
})

test("a probe refused on the last step does not block the completion called after it", async () => {
  const { model } = script([calls(call("p", "inspect")), calls(call("late", "inspect"), call("last", "settle"))])
  const out = await run(model, {
    tools: {
      inspect: { ...loopTool(empty, "read", async () => ({ ok: true, value: 1 })), probe: true },
      settle: loopTool(empty, "settle", async () => ({ ok: true, value: "done" })),
    },
    completion: { kind: "tool", tool: "settle", explorationSteps: 1 },
    budget: { maxSteps: 2 },
  })
  assert.equal(out.status, "completed")
  assert.equal(out.trace[1].calls[0].result.ok, false)
})

it.effect("a new step gets a fresh timeout without resetting the whole deadline", () =>
  Effect.gen(function* () {
    const waits = [0, 1].map(() => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }))
    const { model } = script([calls(call("a", "read")), calls(call("b", "finish"))])
    const tool = loopTool(empty, "read", async (_, ctx) => {
      const w = waits[ctx.step]
      w.entered.resolve()
      await w.release.promise
      return { ok: true, value: ctx.step }
    })
    const fiber = yield* drive(model, input, {
      tools: { read: tool, finish: tool },
      completion: { kind: "tool", tool: "finish", explorationSteps: 1 },
      budget: { maxSteps: 2, stepTimeoutMs: 60000, maxActiveComputeMs: 90000 },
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
