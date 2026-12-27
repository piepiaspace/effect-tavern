// Migrated tool-loop contract suite: drives AgentCore (`runAgent` + `providerStep`) on the fake provider.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { Deferred, Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import type { CallOptions, Message } from "@effect-tavern/provider/src/call.ts"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider/src/fake.ts"
import { deliveredStep } from "@effect-tavern/provider/src/tool-deliver.ts"
import type { LoopStep, ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import { jsonTool, loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import {
  providerStep,
  runAgent,
  type AgentEvent,
  type BlobCasPort,
  type CompletionContract,
} from "../src/agent-core/index.ts"
import { agentTools, foldAgentEvent, makeTurnCas } from "../src/pipeline/agent-call.ts"

const input: Message[] = [{ role: "user", content: "Look it up." }]
const empty = Schema.Struct({})
const call = (name: string, args: unknown = {}, id?: string) => ({ name, input: args, ...(id && { id }) })
const scripted = (replies: FakeReply[], format?: Format) => {
  const requests: FakeCall[] = []
  const model = fake(
    (o) => {
      requests.push(o)
      const r = replies[requests.length - 1]
      assert.ok(r, "unexpected extra request")
      return r
    },
    format ? { format } : {},
  )
  return { model, requests }
}

interface Spec {
  tools: Record<string, LoopTool>
  completion?: CompletionContract
  budget: ToolLoopBudget
  call?: CallOptions
  signal?: AbortSignal
  waitMs?: () => number
  cas?: BlobCasPort
}

const run = (
  model: ReturnType<typeof fake>,
  spec: Spec,
  onEvent?: (e: AgentEvent, events: readonly AgentEvent[]) => void,
) =>
  Effect.gen(function* () {
    const events: AgentEvent[] = []
    const trace: LoopStep[] = []
    const toolStarted = new Map<string, number>()
    const stepStarted = new Map<number, number>()
    const outcome = yield* runAgent({
      snapshot: {
        role: "test",
        model,
        messages: input,
        tools: agentTools(spec.tools),
        call: spec.call ?? {},
        cacheKey: {
          toolChoice: "auto",
          ...(spec.budget.maxOutputTokens !== undefined && { maxOutputTokens: spec.budget.maxOutputTokens }),
          ...(spec.call?.effort !== undefined && { effort: spec.call.effort }),
        },
        completion: spec.completion ?? { kind: "text" },
        budget: spec.budget,
      },
      step: providerStep,
      ...(spec.signal && { signal: spec.signal }),
      ...(spec.waitMs && { waitMs: spec.waitMs }),
      ...(spec.cas && { cas: spec.cas }),
      onEvent: (e) => {
        events.push(e)
        foldAgentEvent(e, trace, [], toolStarted, stepStarted)
        onEvent?.(e, events)
      },
    })
    return { outcome: { ...outcome, trace }, events }
  })

const lookup = (seen: unknown[] = []) =>
  loopTool(Schema.Struct({ key: Schema.String }), "Look a key up", async ({ key }) => {
    seen.push(key)
    return { ok: true, value: `${key}: lit` }
  })
const wireText = (r: FakeCall) => JSON.stringify(r.prompt)

it.effect("a zero-tool run is exactly one streamed request, sending no tools", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([{ text: "Hello there, traveller." }])
    const ac = new AbortController()
    const { outcome, events } = yield* run(model, { tools: {}, budget: { maxSteps: 4 }, signal: ac.signal })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].tools, undefined)
    assert.deepEqual(outcome.status === "completed" && outcome.value, "Hello there, traveller.")
    const texts = events.filter((e) => e.kind === "text")
    assert.ok(texts.length > 1)
    assert.equal(texts.map((e) => (e.kind === "text" ? e.text : "")).join(""), "Hello there, traveller.")
    assert.deepEqual(
      events.map((e) => e.kind).filter((k, i, a) => k !== a[i - 1]),
      ["step-start", "text", "step-end"],
    )
    const plain = scripted([{ text: "ok" }])
    const out = yield* run({ ...plain.model, tools: false }, { tools: {}, budget: { maxSteps: 1 } })
    assert.equal(out.outcome.status, "completed")
  }),
)

it.effect("a multi-step run streams reasoning with its metadata, text, the calls and each step's record", () =>
  Effect.gen(function* () {
    const seen: unknown[] = []
    const { model, requests } = scripted([
      {
        reasoning: "need the lamp",
        reasoningMetadata: { anthropic: { signature: "sig-1" } },
        text: "Let me check.",
        toolCalls: [call("lookup", { key: "lamp" }, "c1"), call("lookup", { key: "door" }, "c2")],
        usage: { input: 10, output: 4 },
      },
      { text: "The lamp is lit.", usage: { input: 3, output: 5, cacheRead: 9 } },
    ])
    const { outcome, events } = yield* run(model, { tools: { lookup: lookup(seen) }, budget: { maxSteps: 4 } })
    assert.equal(outcome.status, "completed")
    if (outcome.status === "completed") assert.equal(outcome.value, "The lamp is lit.")
    assert.deepEqual(seen, ["lamp", "door"])
    assert.equal(requests.length, 2)
    assert.match(wireText(requests[1]), /lamp: lit[^]*door: lit/)
    const reasoning = events.filter((e) => e.kind === "reasoning")
    assert.equal(reasoning.map((e) => (e.kind === "reasoning" ? e.text : "")).join(""), "need the lamp")
    const signed = reasoning.findLast((e) => e.kind === "reasoning" && e.providerOptions)
    assert.ok(signed?.kind === "reasoning")
    assert.deepEqual(signed.providerOptions, { anthropic: { signature: "sig-1" } })
    const parts = (kind: string) => [
      ...new Set(events.flatMap((e) => (e.kind === kind && "part" in e ? [e.part] : []))),
    ]
    assert.deepEqual([parts("reasoning"), parts("text").slice(0, 1), parts("tool-call")], [[0], [1], [2, 3]])
    const order = events.filter((e) => "step" in e && e.step === 0).map((e) => e.kind)
    assert.deepEqual(
      order.filter((k, i) => k !== order[i - 1]),
      [
        "step-start",
        "reasoning",
        "text",
        "tool-input",
        "tool-input-delta",
        "tool-call",
        "tool-input",
        "tool-input-delta",
        "tool-call",
        "step-end",
        "tool-start",
        "tool-end",
        "tool-start",
        "tool-end",
      ],
    )
    const ends = events.flatMap((e) => (e.kind === "step-end" ? [e] : []))
    assert.deepEqual(
      ends.map((e) => [e.step, e.result.finishReason, e.result.usage.input, e.result.usage.cacheRead]),
      [
        [0, "tool-calls", 10, 0],
        [1, "stop", 12, 9],
      ],
    )
    assert.deepEqual(outcome.usage, { input: 22, output: 9, cacheRead: 9, cacheWrite: 0 })
    assert.equal(outcome.trace.length, 2)
  }),
)

it.effect("the step budget ends a run whose model never stops calling", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([
      { text: "", toolCalls: [call("lookup", { key: "a" })] },
      { text: "", toolCalls: [call("lookup", { key: "b" })] },
    ])
    const seen: unknown[] = []
    const { outcome } = yield* run(model, { tools: { lookup: lookup(seen) }, budget: { maxSteps: 2 } })
    assert.deepEqual(outcome.status === "budget_exhausted" && outcome.reason, "steps")
    assert.equal(requests.length, 2)
    assert.deepEqual(seen, ["a", "b"])
  }),
)

it.effect("a run given no step budget goes on until the model answers", () =>
  Effect.gen(function* () {
    const keys = Array.from({ length: 40 }, (_, i) => "k" + i)
    const { model, requests } = scripted([
      ...keys.map((key) => ({ text: "", toolCalls: [call("lookup", { key })] })),
      { text: "done" },
    ])
    const seen: unknown[] = []
    const { outcome } = yield* run(model, { tools: { lookup: lookup(seen) }, budget: {} })
    assert.deepEqual(outcome.status === "completed" && outcome.value, "done")
    assert.equal(requests.length, 41)
    assert.deepEqual(seen, keys)
  }),
)

it.effect("repeating identical input across steps asks for a correction; a different step breaks the streak", () =>
  Effect.gen(function* () {
    const seen: string[] = []
    const validate = loopTool(Schema.Struct({ key: Schema.String, n: Schema.Number }), "Validate", async ({ key }) => {
      seen.push(key)
      return { ok: true, value: key }
    })
    const a = call("validate", { key: "a", n: 1 })
    const b = call("validate", { key: "b", n: 1 })
    const { model, requests } = scripted([
      { text: "", toolCalls: [a] },
      { text: "", toolCalls: [call("validate", { n: 1, key: "a" })] },
      { text: "", toolCalls: [a] },
      { text: "", toolCalls: [b] },
      { text: "", toolCalls: [a] },
      { text: "Done." },
    ])
    const { outcome } = yield* run(model, {
      tools: { validate },
      budget: { maxSteps: 6, maxIdenticalToolSteps: 2 },
    })
    assert.deepEqual(seen, ["a", "a", "b", "a"])
    assert.equal(outcome.trace[2].calls[0].status, "failed")
    assert.match(wireText(requests[3]), /doom_loop/)
    assert.equal(outcome.status, "completed")
  }),
)

it.effect("successive edits may each re-read the same asset", () =>
  Effect.gen(function* () {
    const read = call("read", { key: "card" })
    const { model } = scripted([
      ...["a", "b", "c"].map((key) => ({ text: "", toolCalls: [call("edit", { key }), read] })),
      { text: "Done." },
    ])
    const seen: string[] = []
    yield* run(model, {
      tools: { edit: lookup(seen), read: lookup(seen) },
      budget: { maxSteps: 4, maxIdenticalToolSteps: 2 },
    })
    assert.deepEqual(seen, ["a", "card", "b", "card", "c", "card"])
  }),
)

it.effect("a stop mid-stream aborts the request and ends the run stopped with what had streamed", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([
      { text: "The tide rose over the pier and she counted every exit twice.", delay: 5 },
    ])
    const ac = new AbortController()
    const { outcome, events } = yield* run(
      model,
      { tools: { lookup: lookup() }, budget: { maxSteps: 3 }, signal: ac.signal },
      (e) => {
        if (e.kind === "text") ac.abort()
      },
    )
    assert.equal(outcome.status, "stopped")
    assert.equal(requests.length, 1)
    const end = events.find((e) => e.kind === "step-end")
    assert.ok(end?.kind === "step-end")
    assert.equal(end.result.finishReason, "stopped")
    const kept = JSON.stringify(end.result.response)
    assert.match(kept, /The tide/)
    assert.doesNotMatch(kept, /twice/)
    assert.equal(outcome.trace[0].finishReason, "stopped")
  }),
)

it.effect("a stop mid-tool cuts the tool, closes the call unrun and runs nothing after it", () =>
  Effect.gen(function* () {
    let aborted = false
    let later = 0
    const { model, requests } = scripted([{ text: "", toolCalls: [call("slow", {}, "s1"), call("after", {}, "a1")] }])
    const ac = new AbortController()
    const { outcome, events } = yield* run(
      model,
      {
        tools: {
          slow: loopTool(empty, "Slow", (_, ctx) => {
            ctx.signal.addEventListener("abort", () => (aborted = true))
            return new Promise(() => {})
          }),
          after: loopTool(empty, "After", async () => ({ ok: true, value: ++later })),
        },
        budget: { maxSteps: 3 },
        signal: ac.signal,
      },
      (e) => {
        if (e.kind === "tool-start") queueMicrotask(() => ac.abort())
      },
    )
    assert.equal(outcome.status, "stopped")
    assert.equal(requests.length, 1)
    assert.equal(aborted, true)
    assert.equal(later, 0)
    const ends = events.flatMap((e) => (e.kind === "tool-end" ? [[e.toolCallId, !e.result.ok && e.result.code]] : []))
    assert.deepEqual(ends, [
      ["s1", "aborted"],
      ["a1", "aborted"],
    ])
  }),
)

it.effect("a call its tool refuses is denied, a result the model continues from, and the run goes on", () =>
  Effect.gen(function* () {
    let scope: "admin" | "readonly" = "admin"
    let writes = 0
    const { model, requests } = scripted([
      { text: "", toolCalls: [call("write", {}, "first")] },
      { text: "", toolCalls: [call("write", {}, "second")] },
      { text: "Stopped writing." },
    ])
    const { outcome } = yield* run(model, {
      tools: {
        write: loopTool(empty, "Write", async () => {
          if (scope !== "admin") return { ok: false, code: "denied", message: "the scope is read-only now" }
          writes++
          scope = "readonly"
          return { ok: true, value: writes }
        }),
      },
      budget: { maxSteps: 4 },
    })
    assert.equal(outcome.status, "completed")
    assert.equal(writes, 1)
    assert.deepEqual(
      outcome.trace.flatMap((s) => s.calls.map((c) => c.status)),
      ["completed", "denied"],
    )
    assert.match(wireText(requests[2]), /denied[^]*the scope is read-only now/)
  }),
)

it.effect("a stop while an Effect tool waits cuts it, aborted, and ends the run", () =>
  Effect.gen(function* () {
    const waiting = scripted([{ text: "", toolCalls: [call("write", {}, "w9")] }])
    const ac = new AbortController()
    const asked = Deferred.makeUnsafe<void>()
    const tools = {
      write: loopTool(empty, "Write", () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never))),
    }
    const fiber = yield* run(waiting.model, { tools, budget: { maxSteps: 3 }, signal: ac.signal }).pipe(
      Effect.forkChild,
    )
    yield* Deferred.await(asked)
    ac.abort()
    const stopped = yield* Fiber.join(fiber)
    assert.equal(stopped.outcome.status, "stopped")
    assert.deepEqual(
      stopped.outcome.trace[0].calls.map((c) => [c.toolCallId, c.status]),
      [["w9", "aborted"]],
    )
  }),
)

it.effect("stopping delivery before its parts open leaves no upstream request running", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([{ text: "", toolCalls: [call("narrative", { text: "Too late." })] }])
    const halt = new AbortController()
    const step = yield* deliveredStep(
      model,
      0,
      input,
      { deliver: "tool" },
      () => halt.abort(),
      () => assert.fail(),
      halt.signal,
    )
    assert.equal(step.stopped, true)
    assert.equal(requests.length, 0)
  }),
)

it.effect(
  "a hat delivering through its own tool is one streamed step: its text, decoded as it streams, ends the run",
  () =>
    Effect.gen(function* () {
      const { model, requests } = scripted([
        { text: "", toolCalls: [call("narrative", { text: "Once upon a time." })] },
      ])
      const { outcome, events } = yield* run(model, {
        tools: {},
        budget: { maxSteps: 1 },
        call: { deliver: "tool" },
      })
      assert.deepEqual(
        [outcome.status, outcome.status === "completed" && outcome.value],
        ["completed", "Once upon a time."],
      )
      assert.equal(events.flatMap((e) => (e.kind === "text" ? [e.text] : [])).join(""), "Once upon a time.")
      assert.deepEqual(
        events.map((e) => e.kind).filter((k) => k !== "text"),
        ["step-start", "step-end"],
      )
      assert.deepEqual(
        requests[0].tools?.map((t) => t.name),
        ["narrative"],
      )
      const refused = yield* Effect.flip(
        run(scripted([]).model, { tools: { lookup: lookup() }, budget: { maxSteps: 2 }, call: { deliver: "tool" } }),
      )
      assert.match(String(refused), /delivers the whole reply through its own tool/)
    }),
)

it.effect(
  "CAS spills large output uniformly: trace, events and model see one bounded form and read_output pages it",
  () =>
    Effect.gen(function* () {
      const big = "x".repeat(40_000)
      const { model, requests } = scripted([{ text: "", toolCalls: [call("dump", {}, "d1")] }, { text: "Seen." }])
      const cas = makeTurnCas()
      const { outcome } = yield* run(model, {
        tools: { dump: loopTool(empty, "Dump", async () => ({ ok: true, value: big })) },
        budget: { maxSteps: 3 },
        cas,
      })
      const trace = outcome.trace[0].calls[0]
      assert.equal(trace.result.ok, true)
      assert.match(wireText(requests[1]), /read_output/)
      assert.doesNotMatch(wireText(requests[1]), /x{2000}/)
      // read_output was injected from Step 0 on the frozen tool surface
      assert.ok(requests[0].tools?.some((t) => t.name === "read_output"))
    }),
)

it.effect(
  "a failing tool: an error result continues, a foreign failure or timeout is a result, a throw fails the run",
  () =>
    Effect.gen(function* () {
      const hung = Promise.withResolvers<void>()
      const { model, requests } = scripted([
        { text: "", toolCalls: [call("refuse"), call("remote", { q: "tide" }), call("hang")] },
        { text: "Carrying on." },
      ])
      const fiber = yield* run(model, {
        tools: {
          refuse: loopTool(empty, "Refuse", async () => ({ ok: false, code: "not_found", message: "no such key" })),
          remote: jsonTool({
            description: "A remote search",
            inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
            execute: async () => {
              throw new Error("connect ECONNREFUSED 127.0.0.1:9")
            },
          }),
          hang: jsonTool({
            description: "A server that never answers",
            inputSchema: { type: "object" },
            timeoutMs: 30_000,
            execute: () => {
              hung.resolve()
              return new Promise(() => {})
            },
          }),
        },
        budget: { maxSteps: 3 },
      }).pipe(Effect.forkChild)
      yield* Effect.promise(() => hung.promise)
      yield* TestClock.adjust(30_000)
      const { outcome } = yield* Fiber.join(fiber)
      assert.equal(outcome.status, "completed")
      assert.deepEqual(
        outcome.trace[0].calls.map((c) => [c.name, c.status, c.result.ok ? "ok" : c.result.code]),
        [
          ["refuse", "failed", "not_found"],
          ["remote", "failed", "tool_failed"],
          ["hang", "failed", "timeout"],
        ],
      )
      assert.match(wireText(requests[1]), /ECONNREFUSED/)

      const broken = scripted([{ text: "", toolCalls: [call("boom")] }])
      const error = yield* run(broken.model, {
        tools: {
          boom: loopTool(empty, "Boom", async () => {
            throw new Error("storage unavailable")
          }),
        },
        budget: { maxSteps: 3 },
      }).pipe(Effect.flip)
      assert.match(String(error), /storage unavailable/)
    }),
)

it.effect("across steps the tools stay the same and the two breakpoints move with the document", () =>
  Effect.gen(function* () {
    const steps = 4
    const { model, requests } = scripted(
      [
        ...Array.from({ length: steps - 1 }, (_, i) => ({ text: "", toolCalls: [call("lookup", { key: `k${i}` })] })),
        { text: "done" },
      ],
      "anthropic",
    )
    const { outcome } = yield* run(model, { tools: { lookup: lookup() }, budget: { maxSteps: steps } }).pipe(
      Effect.provideService(CallCadenceRef, "burst"),
    )
    assert.equal(outcome.status, "completed")
    const marks = (r: FakeCall) => r.prompt.flatMap((m, i) => (m.providerOptions?.anthropic?.cacheControl ? [i] : []))
    assert.deepEqual(
      requests.map((r) => [r.prompt.length, marks(r)]),
      [
        [1, [0]],
        [3, [0, 2]],
        [5, [2, 4]],
        [7, [4]],
      ],
    )
    for (const r of requests) assert.deepEqual(r.tools, requests[0].tools)
    assert.deepEqual(
      requests.map((r) => r.toolChoice),
      requests.map(() => ({ type: "auto" })),
    )
    const once = scripted([{ text: "done" }], "anthropic")
    yield* run(once.model, { tools: { lookup: lookup() }, budget: { maxSteps: 2 } })
    assert.deepEqual(marks(once.requests[0]), [])
  }),
)

it.effect(
  "sampling goes out only as set, and a request the driver would silently change is refused before sending",
  () =>
    Effect.gen(function* () {
      const set = scripted([{ text: "ok" }])
      yield* run(set.model, { tools: {}, budget: { maxSteps: 1 }, call: { sampling: { temperature: 0.4 } } })
      assert.equal(set.requests[0].temperature, 0.4)
      assert.equal(set.requests[0].topP, undefined)
      const unset = scripted([{ text: "ok" }])
      yield* run(unset.model, { tools: {}, budget: { maxSteps: 1 } })
      assert.equal(unset.requests[0].temperature, undefined)
      const claude = scripted([], "anthropic")
      const error = yield* run(claude.model, {
        tools: {},
        budget: { maxSteps: 1 },
        call: { effort: "high", sampling: { temperature: 0.4 } },
      }).pipe(Effect.flip)
      assert.match(String(error), /temperature cannot be sent with thinking on/)
      assert.equal(claude.requests.length, 0)
    }),
)

const narrative = (seen: unknown[] = []): Spec => ({
  tools: {
    lookup: lookup(seen),
    deliver: loopTool(Schema.Struct({ text: Schema.String }), "Narrate", async () => ({
      ok: true,
      value: "delivered",
    })),
  },
  completion: { kind: "tool", tool: "deliver", explorationSteps: 1, streamTextField: "text" },
  budget: { maxSteps: 2 },
})
const prose = (events: AgentEvent[]) => events.flatMap((e) => (e.kind === "deliver-text" ? [e.text] : []))
const passage = 'Her lamp\nsaid "hello". 🕯️'

it.effect("only delivery arguments stream as prose, with or without a preceding probe or buffered driver", () =>
  Effect.forEach(
    [false, true],
    (bufferedTools) =>
      Effect.forEach(
        [false, true],
        (probe) =>
          Effect.gen(function* () {
            const { model, requests } = scripted([
              ...(probe ? [{ text: "Checking now.", toolCalls: [call("lookup", { key: "lamp" })] }] : []),
              { bufferedTools, text: "All set.", toolCalls: [call("deliver", { text: passage })] },
            ])
            const { events, outcome } = yield* run(model, narrative())
            assert.equal(outcome.status, "completed")
            assert.equal(requests.length, probe ? 2 : 1)
            assert.equal(prose(events).join(""), passage)
            assert.equal(prose(events).length === 1, bufferedTools)
            assert.ok(events.every((e) => e.kind !== "deliver-text" || e.step === requests.length - 1))
            assert.match(JSON.stringify(outcome.trace.at(-1)?.response), /All set/)
          }),
        { discard: true },
      ),
    { discard: true },
  ),
)

it.effect("stop keeps just what the delivery decoder emitted, empty while exploring", () =>
  Effect.forEach(
    [true, false],
    (exploring) =>
      Effect.gen(function* () {
        const ac = new AbortController()
        const { model } = scripted([
          { delay: 4, text: exploring ? "Looking for details." : "", toolCalls: [call("deliver", { text: passage })] },
        ])
        const { outcome, events } = yield* run(model, { ...narrative(), signal: ac.signal }, (e) => {
          if (e.kind === (exploring ? "text" : "deliver-text")) ac.abort()
        })
        assert.equal(outcome.status, "stopped")
        const kept = prose(events).join("")
        assert.ok(passage.startsWith(kept) && kept.length < passage.length)
        assert.equal(kept.length === 0, exploring)
        if (!exploring) assert.equal(outcome.trace[0].calls[0].status, "aborted")
      }),
    { discard: true },
  ),
)

it.effect("length before JSON closes keeps the decoded prefix and closes the open call", () =>
  Effect.gen(function* () {
    const { model } = scripted([
      {
        text: "",
        cut: true,
        toolCalls: [{ ...call("deliver"), rawInput: '{"text":"艾琳\\n抬头\\uD83D', unclosed: true }],
      },
    ])
    const { outcome, events } = yield* run(model, narrative())
    assert.equal(outcome.status === "budget_exhausted" && outcome.reason, "output_tokens")
    assert.equal(prose(events).join(""), "艾琳\n抬头")
    assert.equal(outcome.trace[0].calls[0].status, "aborted")
  }),
)

it.effect("the first delivery locks out parallel probes and duplicate deliveries in either order", () =>
  Effect.gen(function* () {
    const seen: unknown[] = []
    const { model } = scripted([
      {
        text: "",
        toolCalls: [
          call("lookup", { key: "door" }),
          call("deliver", { text: passage }),
          call("lookup", { key: "lamp" }),
          call("deliver", { text: "second" }),
        ],
      },
    ])
    const { outcome, events } = yield* run(model, narrative(seen))
    assert.equal(outcome.status, "completed")
    assert.equal(prose(events).join(""), passage)
    assert.deepEqual(seen, [])
    assert.deepEqual(
      outcome.trace[0].calls.map((c) => c.status),
      ["aborted", "completed", "aborted", "aborted"],
    )
    assert.equal(events.filter((e) => e.kind === "tool-end").length, 4)
  }),
)

it.effect("plain replies never finish a delivery, and malformed arguments can be corrected before prose begins", () =>
  Effect.gen(function* () {
    const plain = scripted([{ text: "notes" }, { text: "more notes" }])
    const { events, outcome } = yield* run(plain.model, narrative())
    assert.equal(outcome.status, "did_not_commit")
    assert.match(wireText(plain.requests[1]), /Call deliver/)
    assert.deepEqual(prose(events), [])
    yield* Effect.forEach(
      [{}, { text: 3 }],
      (args) =>
        Effect.gen(function* () {
          const { model } = scripted([
            { text: "skip", toolCalls: [call("deliver", args)] },
            { text: "", toolCalls: [call("deliver", { text: "ok" })] },
          ])
          const retried = yield* run(model, narrative())
          assert.equal(retried.outcome.trace[0].calls[0].status, "failed")
          assert.equal(retried.outcome.status, "completed")
          assert.deepEqual(prose(retried.events), ["ok"])
        }),
      { discard: true },
    )
  }),
)

it.effect("input caps refuse unsent requests and include actual prior usage", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([
      { text: "", toolCalls: [call("lookup", { key: "lamp" })], usage: { input: 10000 } },
    ])
    const first = yield* run(model, { tools: { lookup: lookup() }, budget: { maxStepInputTokens: 20 } })
    assert.equal(first.outcome.status === "budget_exhausted" && first.outcome.reason, "step_input_tokens")
    assert.equal(first.outcome.trace.length, 0)
    assert.equal(requests.length, 0)
    const next = yield* run(model, { tools: { lookup: lookup() }, budget: { maxTotalInputTokens: 10000 } })
    assert.equal(next.outcome.status === "budget_exhausted" && next.outcome.reason, "total_input_tokens")
    assert.equal(next.outcome.trace.length, 1)
    assert.equal(requests.length, 1)
  }),
)

it.effect(
  "an oversized UTF-8 result registers no evidence without CAS and does not fire onAccepted when CAS spills",
  () =>
    Effect.gen(function* () {
      const { model, requests } = scripted([
        { text: "", toolCalls: [call("read", { size: 6000 })] },
        { text: "", toolCalls: [call("read", { size: 2 })] },
        { text: "ok" },
      ])
      const accepted: number[] = []
      const read = loopTool(Schema.Struct({ size: Schema.Int }), "Read", async ({ size }, ctx) => {
        ctx.onAccepted?.(() => accepted.push(size))
        return { ok: true, value: "字".repeat(size) }
      })
      const { outcome } = yield* run(model, { tools: { read }, budget: { maxSteps: 3 } })
      assert.deepEqual(accepted, [2])
      assert.equal(outcome.trace[0].calls[0].status, "failed")
      assert.match(wireText(requests[1]), /result_too_large/)
      assert.doesNotMatch(wireText(requests[1]), /字/)
      assert.match(wireText(requests[2]), /字字/)

      // With CAS enabled (e.g. Dream stage): a spilled/truncated read still MUST NOT trigger onAccepted!
      const acceptedWithCas: number[] = []
      const readCas = loopTool(Schema.Struct({ size: Schema.Int }), "Read", async ({ size }, ctx) => {
        ctx.onAccepted?.(() => acceptedWithCas.push(size))
        return { ok: true, value: "字".repeat(size) }
      })
      const casRun = scripted([
        { text: "", toolCalls: [call("read", { size: 6000 })] },
        { text: "", toolCalls: [call("read", { size: 2 })] },
        { text: "ok" },
      ])
      const outCas = yield* run(casRun.model, { tools: { read: readCas }, budget: { maxSteps: 3 }, cas: makeTurnCas() })
      assert.equal(outCas.outcome.status, "completed")
      assert.deepEqual(acceptedWithCas, [2])
    }),
)

it.effect("malformed delivery after a visible prefix fails without a second draft", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([
      { text: "notes", toolCalls: [{ ...call("deliver"), rawInput: '{"text":"Visible prefix",' }] },
    ])
    const events: AgentEvent[] = []
    const error = yield* Effect.flip(run(model, narrative(), (e) => events.push(e)))
    assert.match(String(error), /Invalid delivery/)
    assert.equal(requests.length, 1)
    assert.equal(prose(events).join(""), "Visible prefix")
  }),
)

it.effect("a call's ms is its own work: the wait on the player within it is told apart", () =>
  Effect.gen(function* () {
    const { model } = scripted([
      { text: "", toolCalls: [call("ask", {}, "a"), call("ask", {}, "b"), call("read", {}, "r")] },
      { text: "ok" },
    ])
    let now = 0
    let waited = 50
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now)
    yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()))
    const spends = (work: number, wait: number) =>
      loopTool(empty, "Spend time", () =>
        Effect.sync(() => {
          now += work + wait
          waited += wait
          return { ok: true as const, value: true }
        }),
      )
    const { outcome } = yield* run(model, {
      tools: { ask: spends(30, 2000), read: spends(5, 0) },
      budget: {},
      waitMs: () => waited,
    })
    assert.deepEqual(
      outcome.trace[0].calls.map((c) => [c.ms, c.waitMs]),
      [
        [30, 2000],
        [30, 2000],
        [5, undefined],
      ],
    )
  }),
)
