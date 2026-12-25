// The tool loop on the fake provider: what a run streams, how it stops, what its budget and a refusing tool do, how a
// result re-enters the conversation, and where its cache breakpoints stand across steps.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { Deferred, Effect, Fiber, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vite-plus/test"
import { CallCadenceRef } from "../src/cache.ts"
import type { Message } from "../src/call.ts"
import { fake, type FakeCall, type FakeReply } from "../src/fake.ts"
import { traceEvent, type LoopStep, type ToolLoopEvent, type ToolLoopOptions } from "../src/tool-events.ts"
import { deliveredStep } from "../src/tool-deliver.ts"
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
    const signed = reasoning.findLast((e) => e.kind === "reasoning" && e.providerOptions)
    assert.ok(signed?.kind === "reasoning")
    assert.deepEqual(signed.providerOptions, { anthropic: { signature: "sig-1" } })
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

it.effect("a call its tool refuses is denied, a result the model continues from, and the run goes on", () =>
  Effect.gen(function* () {
    let scope: "admin" | "readonly" = "admin"
    let writes = 0
    const { model, requests } = scripted([
      { text: "", toolCalls: [call("write", {}, "first")] },
      { text: "", toolCalls: [call("write", {}, "second")] },
      { text: "Stopped writing." },
    ])
    // the tool guards itself, read at each call: the scope lowered by the first call binds the second
    const { outcome, events } = yield* run(model, {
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
      events.flatMap((e) => (e.kind === "tool-end" ? [e.trace.status] : [])),
      ["completed", "denied"],
    )
    assert.match(wireText(requests[2]), /denied[^]*the scope is read-only now/)
  }),
)

it.effect("a stop while a tool waits (on a person, say) cuts it, aborted, and ends the run", () =>
  Effect.gen(function* () {
    const waiting = scripted([{ text: "", toolCalls: [call("write", {}, "w9")] }])
    const { signal, stop } = stopper()
    const asked = Deferred.makeUnsafe<void>()
    const tools = {
      write: loopTool(empty, "Write", () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never))),
    }
    const fiber = yield* run(waiting.model, { tools, budget: { maxSteps: 3 }, stop: signal }).pipe(Effect.forkChild)
    yield* Deferred.await(asked)
    stop()
    const stopped = yield* Fiber.join(fiber)
    assert.equal(stopped.outcome.status, "stopped")
    assert.deepEqual(
      stopped.events.flatMap((e) => (e.kind === "tool-end" ? [[e.trace.toolCallId, e.trace.status]] : [])),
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
        ["step-start", "step-end", "done"],
      )
      assert.deepEqual(
        requests[0].tools?.map((t) => t.name),
        ["narrative"],
      )
      // a tool beside the delivery is refused before anything is sent
      const refused = yield* Effect.flip(
        run(scripted([]).model, { tools: { lookup: lookup() }, budget: { maxSteps: 2 }, call: { deliver: "tool" } }),
      )
      assert.match(refused.message, /delivers the whole reply through its own tool/)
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

const narrative = (seen: unknown[] = []): ToolLoopOptions => ({
  tools: {
    lookup: lookup(seen),
    deliver: loopTool(Schema.Struct({ text: Schema.String }), "Narrate", async () => ({
      ok: true,
      value: "delivered",
    })),
  },
  completion: { tool: "deliver", streamTextField: "text" },
  budget: { maxSteps: 2 },
})
const prose = (events: ToolLoopEvent[]) => events.flatMap((e) => (e.kind === "deliver-text" ? [e.text] : []))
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
        const { signal, stop } = stopper()
        const { model } = scripted([
          { delay: 4, text: exploring ? "Looking for details." : "", toolCalls: [call("deliver", { text: passage })] },
        ])
        const { outcome, events } = yield* run(model, { ...narrative(), stop: signal }, (e) => {
          if (e.kind === (exploring ? "text" : "deliver-text")) stop()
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
    assert.equal(outcome.status === "budget_exhausted" && outcome.reason, "steps")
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

it.effect("an oversized UTF-8 result registers no evidence and goes back as an error, never a clipped success", () =>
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
  }),
)

it.effect("malformed delivery after a visible prefix fails without a second draft", () =>
  Effect.gen(function* () {
    const { model, requests } = scripted([
      { text: "notes", toolCalls: [{ ...call("deliver"), rawInput: '{"text":"Visible prefix",' }] },
    ])
    const events: ToolLoopEvent[] = []
    const error = yield* Effect.flip(drainToolLoop(runToolLoop(model, input, narrative()), (e) => events.push(e)))
    assert.match(error.message, /Invalid delivery/)
    assert.equal(requests.length, 1)
    assert.equal(prose(events).join(""), "Visible prefix")
    assert.equal(error.trace[0].calls[0].status, "failed")
  }),
)

it("interruption retains open tool calls and completion replaces them exactly once", () => {
  const trace: LoopStep[] = []
  traceEvent(trace, { kind: "step-start", step: 0, messages: input })
  traceEvent(trace, { kind: "tool-input", step: 0, part: 0, name: "peek", toolCallId: "p" })
  const opened = trace[0].calls[0]
  assert.equal(opened.status, "aborted")
  const done = { ...opened, status: "completed" as const, result: { ok: true as const, value: "rain" } }
  traceEvent(trace, { kind: "tool-end", step: 0, trace: done })
  assert.deepEqual(trace[0].calls, [done])
})

it.effect("a call's ms is its own work: the wait on the player within it is told apart", () =>
  Effect.gen(function* () {
    const { model } = scripted([
      { text: "", toolCalls: [call("ask", {}, "a"), call("ask", {}, "b"), call("read", {}, "r")] },
      { text: "ok" },
    ])
    let now = 0
    let waited = 50 // an earlier step's wait is no call's here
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
      stop: { ...stopper().signal, waitMs: () => waited },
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
