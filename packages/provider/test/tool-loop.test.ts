// The tool loop on the fake provider: what a run streams, how it stops, what its budget and its authorization do, how a
// result re-enters the conversation, and where its cache breakpoints stand across steps.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { Deferred, Effect, Fiber, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { ApprovalHandlerRef, makeApprovalRegistry, type ToolAuthorization } from "../src/approval.ts"
import { CallCadenceRef } from "../src/cache.ts"
import type { Message } from "../src/call.ts"
import { fake, type FakeCall, type FakeReply } from "../src/fake.ts"
import type { ToolLoopEvent, ToolLoopOptions } from "../src/tool-events.ts"
import { drainToolLoop, runToolLoop } from "../src/tool-loop.ts"
import { jsonTool, loopTool } from "../src/tools.ts"
import type { Format } from "../src/url.ts"

const input: Message[] = [{ role: "user", content: "Look it up." }]
const empty = Schema.Struct({})
const call = (name: string, args: unknown = {}, id?: string) => ({ name, input: args, ...(id && { id }) })
/** A model answering each request with the next reply. */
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
const run = (
  model: ReturnType<typeof fake>,
  options: ToolLoopOptions,
  onEvent?: (e: ToolLoopEvent, events: readonly ToolLoopEvent[]) => void,
) =>
  Effect.gen(function* () {
    const events: ToolLoopEvent[] = []
    const outcome = yield* drainToolLoop(runToolLoop(model, input, options), (e) => {
      events.push(e)
      onEvent?.(e, events)
    })
    return { outcome, events }
  })
const stopper = () => {
  const d = Deferred.makeUnsafe<void>()
  return {
    signal: { stopped: () => Deferred.isDoneUnsafe(d), onStop: Deferred.await(d) },
    stop: () => void Deferred.doneUnsafe(d, Effect.void),
  }
}
const lookup = (seen: unknown[] = []) =>
  loopTool(Schema.Struct({ key: Schema.String }), "Look a key up", async ({ key }) => {
    seen.push(key)
    return { ok: true, value: `${key}: lit` }
  })
const wireText = (r: FakeCall) => JSON.stringify(r.prompt)

it.effect("a zero-tool run is exactly one streamed request, sending no tools", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([{ text: "Hello there, traveller." }])
    // a stop that is never sent changes nothing
    const { outcome, events } = yield* run(model, { tools: {}, budget: { maxSteps: 4 }, stop: stopper().signal })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].tools, undefined)
    assert.deepEqual(outcome.status === "completed" && outcome.value, "Hello there, traveller.")
    // the text arrives as the provider streams it, in pieces, before the step's record
    const texts = events.filter((e) => e.kind === "text")
    assert.ok(texts.length > 1)
    assert.equal(texts.map((e) => (e.kind === "text" ? e.text : "")).join(""), "Hello there, traveller.")
    assert.deepEqual(
      events.map((e) => e.kind).filter((k, i, a) => k !== a[i - 1]),
      ["step-start", "text", "step-end", "done"],
    )
    // a connection without native tool calling still takes a plain run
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
    // the second request reads both results, in order, after the assistant's own turn
    assert.match(wireText(requests[1]), /lamp: lit[^]*door: lit/)
    const reasoning = events.filter((e) => e.kind === "reasoning")
    assert.equal(reasoning.map((e) => (e.kind === "reasoning" ? e.text : "")).join(""), "need the lamp")
    const last = reasoning.at(-1)
    assert.ok(last?.kind === "reasoning")
    assert.deepEqual(last.providerOptions, { anthropic: { signature: "sig-1" } })
    // parts are numbered in the order they open: reasoning, text, then the two calls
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
        "tool-call",
        "tool-input",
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
      ends.map((e) => [e.step, e.call.finishReason, e.call.usage.input, e.call.usage.cacheRead]),
      [
        [0, "tool-calls", 10, 0],
        [1, "stop", 12, 9], // input counts what the cache read
      ],
    )
    assert.equal(ends[0].call.messages.length, 1)
    assert.ok(ends[0].call.response.some((m) => m.role === "assistant"))
    const traces = events.flatMap((e) => (e.kind === "tool-end" ? [e.trace] : []))
    assert.deepEqual(
      traces.map((t) => [t.toolCallId, t.status, t.result.ok]),
      [
        ["c1", "completed", true],
        ["c2", "completed", true],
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
    // a tool that acts runs on the last step too; only a probe would be refused there
    assert.deepEqual(seen, ["a", "b"])
  }),
)

it.effect("a stop mid-stream aborts the request and ends the run stopped with what had streamed", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([
      { text: "The tide rose over the pier and she counted every exit twice.", delay: 5 },
    ])
    const { signal, stop } = stopper()
    const { outcome, events } = yield* run(
      model,
      { tools: { lookup: lookup() }, budget: { maxSteps: 3 }, stop: signal },
      (e) => {
        if (e.kind === "text") stop()
      },
    )
    assert.equal(outcome.status, "stopped")
    assert.equal(requests.length, 1)
    const end = events.find((e) => e.kind === "step-end")
    assert.ok(end?.kind === "step-end")
    assert.equal(end.call.finishReason, "stopped")
    const kept = JSON.stringify(end.call.response)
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
    const { signal, stop } = stopper()
    const { outcome, events } = yield* run(
      model,
      {
        tools: {
          // a tool that never answers, and ignores its signal beyond noting it
          slow: loopTool(empty, "Slow", (_, ctx) => {
            ctx.signal.addEventListener("abort", () => (aborted = true))
            return new Promise(() => {})
          }),
          after: loopTool(empty, "After", async () => ({ ok: true, value: ++later })),
        },
        budget: { maxSteps: 3 },
        stop: signal,
      },
      (e) => {
        if (e.kind === "tool-start") stop()
      },
    )
    assert.equal(outcome.status, "stopped")
    assert.equal(requests.length, 1)
    assert.equal(aborted, true)
    assert.equal(later, 0)
    const ends = events.flatMap((e) => (e.kind === "tool-end" ? [e.trace] : []))
    assert.deepEqual(
      ends.map((t) => [t.toolCallId, t.status]),
      [
        ["s1", "aborted"],
        ["a1", "aborted"],
      ],
    )
    assert.equal(events.at(-1)?.kind, "done")
  }),
)

const asking =
  (summary = "Write the card"): (() => Effect.Effect<ToolAuthorization>) =>
  () =>
    Effect.succeed({ kind: "ask", summary })

it.effect.each([{ approved: true }, { approved: false }])(
  "an approved call runs; a denied one is a result the model continues from (approved: $approved)",
  ({ approved }) =>
    Effect.gen(function* () {
      let writes = 0
      const { model, requests } = scripted([
        { text: "", toolCalls: [call("write", {}, "w1")] },
        { text: approved ? "Written." : "Understood, I left it." },
      ])
      const { outcome, events } = yield* run(model, {
        tools: { write: loopTool(empty, "Write", async () => ({ ok: true, value: ++writes })) },
        budget: { maxSteps: 3 },
        authorize: asking(),
      }).pipe(
        Effect.provideService(ApprovalHandlerRef, {
          requestApproval: (req) =>
            Effect.succeed(approved ? { approved: true } : { approved: false, reason: `not now: ${req.summary}` }),
        }),
      )
      assert.equal(outcome.status, "completed")
      assert.equal(writes, approved ? 1 : 0)
      const asked = events.find((e) => e.kind === "approval")
      assert.ok(asked?.kind === "approval")
      assert.deepEqual(
        [asked.approval.toolName, asked.approval.toolCallId, asked.approval.summary],
        ["write", "w1", "Write the card"],
      )
      const resolved = events.find((e) => e.kind === "approval-resolved")
      assert.ok(resolved?.kind === "approval-resolved")
      assert.equal(resolved.outcome, approved ? "approved" : "denied")
      assert.equal(resolved.approvalId, asked.approval.approvalId)
      const trace = events.flatMap((e) => (e.kind === "tool-end" ? [e.trace] : []))[0]
      assert.equal(trace.status, approved ? "completed" : "denied")
      assert.equal(
        events.some((e) => e.kind === "tool-start"),
        approved,
      )
      if (!approved) assert.match(wireText(requests[1]), /denied[^]*not now: Write the card/)
    }),
)

it.effect("with no handler a call that asks is declined, fail-closed, and the run goes on", () =>
  Effect.gen(function* () {
    let writes = 0
    const { model, requests } = scripted([{ text: "", toolCalls: [call("write")] }, { text: "I could not." }])
    const { outcome } = yield* run(model, {
      tools: { write: loopTool(empty, "Write", async () => ({ ok: true, value: ++writes })) },
      budget: { maxSteps: 3 },
      authorize: asking(),
    })
    assert.equal(outcome.status, "completed")
    assert.equal(writes, 0)
    assert.match(wireText(requests[1]), /interactive approval unavailable/)
    assert.equal(outcome.trace[0].calls[0].status, "denied")
  }),
)

it.effect("a registry answers a pending approval, and a stop while one waits withdraws it and ends the run", () =>
  Effect.gen(function* () {
    // answered through the registry, as a session's view answers it
    const registry = makeApprovalRegistry()
    const answered = scripted([{ text: "", toolCalls: [call("write")] }, { text: "Done." }])
    let writes = 0
    const tools = { write: loopTool(empty, "Write", async () => ({ ok: true, value: ++writes })) }
    const { outcome } = yield* run(answered.model, { tools, budget: { maxSteps: 3 }, authorize: asking() }, (e) => {
      if (e.kind === "approval") {
        const id = e.approval.approvalId
        const answer = () => (registry.resolve(id, { approved: true }) ? undefined : void setTimeout(answer, 1))
        answer()
      }
    }).pipe(Effect.provideService(ApprovalHandlerRef, registry.handler))
    assert.equal(outcome.status, "completed")
    assert.equal(writes, 1)
    assert.deepEqual(registry.pending(), [])
    assert.equal(registry.resolve("approval-none", { approved: true }), false)

    // stopped while it waits: nobody answers, the Stop ends the run and the registry is left empty
    const waiting = scripted([{ text: "", toolCalls: [call("write", {}, "w9")] }])
    const { signal, stop } = stopper()
    let pendingAtStop = -1
    const stopped = yield* run(
      waiting.model,
      { tools, budget: { maxSteps: 3 }, authorize: asking(), stop: signal },
      (e) => {
        if (e.kind === "approval") {
          const go = () => {
            if (!registry.pending().length) return void setTimeout(go, 1)
            pendingAtStop = registry.pending().length
            stop()
          }
          go()
        }
      },
    ).pipe(Effect.provideService(ApprovalHandlerRef, registry.handler))
    assert.equal(stopped.outcome.status, "stopped")
    assert.equal(pendingAtStop, 1)
    assert.deepEqual(registry.pending(), [])
    assert.equal(writes, 1)
    const resolved = stopped.events.find((e) => e.kind === "approval-resolved")
    assert.ok(resolved?.kind === "approval-resolved")
    assert.equal(resolved.outcome, "stopped")
    assert.deepEqual(
      stopped.events.flatMap((e) => (e.kind === "tool-end" ? [[e.trace.toolCallId, e.trace.status]] : [])),
      [["w9", "aborted"]],
    )
  }),
)

it.effect("authorization is asked per call, so a permission lowered between steps binds the next call", () =>
  Effect.gen(function* () {
    let scope: "admin" | "readonly" = "admin"
    const asked: string[] = []
    let writes = 0
    const { model, requests } = scripted([
      { text: "", toolCalls: [call("write", {}, "first")] },
      { text: "", toolCalls: [call("write", {}, "second")] },
      { text: "Stopped writing." },
    ])
    const { outcome, events } = yield* run(model, {
      tools: {
        write: loopTool(empty, "Write", async () => {
          writes++
          scope = "readonly" // the user lowers the permission while the run is going
          return { ok: true, value: writes }
        }),
      },
      budget: { maxSteps: 4 },
      authorize: (c) =>
        Effect.sync(() => {
          asked.push(c.toolCallId)
          return scope === "admin" ? { kind: "allow" } : { kind: "deny", reason: "the scope is read-only now" }
        }),
    })
    assert.equal(outcome.status, "completed")
    assert.deepEqual(asked, ["first", "second"])
    assert.equal(writes, 1)
    assert.deepEqual(
      events.flatMap((e) => (e.kind === "tool-end" ? [e.trace.status] : [])),
      ["completed", "denied"],
    )
    assert.match(wireText(requests[2]), /the scope is read-only now/)
  }),
)

it.effect("a result is rewritten before anything keeps it: the trace, the events and the model see one form", () =>
  Effect.gen(function* () {
    const big = "x".repeat(40_000)
    const { model, requests } = scripted([{ text: "", toolCalls: [call("dump", {}, "d1")] }, { text: "Seen." }])
    const { events } = yield* run(model, {
      tools: { dump: loopTool(empty, "Dump", async () => ({ ok: true, value: big })) },
      budget: { maxSteps: 3 },
      rewriteResult: (result, c) =>
        Effect.succeed(
          result.ok && typeof result.value === "string" && result.value.length > 16_384
            ? {
                ok: true,
                value: { storage: "blob", byteLength: result.value.length, head: result.value.slice(0, 8), of: c.name },
              }
            : result,
        ),
    })
    const trace = events.flatMap((e) => (e.kind === "tool-end" ? [e.trace] : []))[0]
    assert.deepEqual(trace.result, {
      ok: true,
      value: { storage: "blob", byteLength: 40_000, head: "xxxxxxxx", of: "dump" },
    })
    assert.match(wireText(requests[1]), /byteLength/)
    assert.doesNotMatch(wireText(requests[1]), /x{100}/)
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
      assert.match(error.message, /storage unavailable/)
      assert.equal(error.trace.length, 1)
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
        [1, [0]], // the first request writes its own end
        [3, [0, 2]], // each next one reads what the one before sent, and writes its own end
        [5, [2, 4]],
        [7, [4]], // the last reads and writes nothing no one would read
      ],
    )
    for (const r of requests) assert.deepEqual(r.tools, requests[0].tools)
    assert.deepEqual(
      requests.map((r) => r.toolChoice),
      requests.map(() => ({ type: "auto" })),
    )
    // with no cadence, a run is oneshot and marks nothing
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
      assert.match(error.message, /temperature cannot be sent with thinking on/)
      assert.equal(claude.requests.length, 0)
    }),
)

it.effect("the event stream ends on done once and can be consumed as a plain stream", () =>
  Effect.gen(function* () {
    const { model } = scripted([{ text: "", toolCalls: [call("lookup", { key: "a" })] }, { text: "fine" }])
    const kinds = yield* runToolLoop(model, input, { tools: { lookup: lookup() }, budget: { maxSteps: 3 } }).pipe(
      Stream.map((e) => e.kind),
      Stream.runCollect,
    )
    assert.equal(kinds.filter((k) => k === "done").length, 1)
    assert.equal(kinds.at(-1), "done")
  }),
)
