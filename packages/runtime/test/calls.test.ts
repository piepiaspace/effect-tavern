import { wearing } from "../support/wearing.ts"
import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { HatId, NodeId, ProductId } from "../src/ids.ts"
// Every call a stage makes is reported by exactly one `call` event, landed or failed: a failed one carries the fault
// (provider fault.ts `readFault`) and the model's id, and comes before the stream fails. One turn on the self-check card
// with a lexicon (lookup, narrate, polish and record go out), then the same turn failing at each stage in turn, and a demand.
import assert from "node:assert/strict"
import { bind, fake, type FakeCall, type Model } from "@effect-tavern/provider"
import { Cause, Effect, Exit, Stream } from "effect"
import type { Hat } from "../src/fragment.ts"
import { makeSession, type Event, type Phase } from "../src/session.ts"
import { prose } from "../src/journal.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { emitting } from "../src/pipeline/events.ts"
import { loadCard, chat, theatersOff } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const base = await loadCard("wuxia")
const card = {
  ...base,
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" as const }],
}
const canned = { notes: "N", options: ["A", "B", "C", "D"], people: [], scene: { place: "P", present: [] } }
/** What an Anthropic endpoint throws for a refused key, in the shape ai-sdk's `APICallError` carries it. */
const refused = () =>
  Object.assign(new Error("invalid x-api-key"), {
    name: "AI_APICallError",
    statusCode: 401,
    url: "https://api.anthropic.com/v1/messages",
    responseBody: JSON.stringify({
      type: "error",
      error: { type: "authentication_error", message: "invalid x-api-key" },
    }),
    isRetryable: false,
  })
const scripted = (fail?: Phase) =>
  fake((o) => {
    const d = readStage(o)
    if (d.phase === fail) {
      throw refused()
    }
    if (d.phase === "narrate") return { text: "不是这样而是那样。".repeat(30) }
    return defaultAnswer(d, canned)
  })

const run = async (fail?: Phase, demand = false, cardOverride?: typeof card) => {
  const model = scripted(demand ? undefined : fail)
  let current = model
  const S = makeSession({ card: cardOverride ?? card, rows: () => theatersOff, model: () => current })
  const root = laid(S, card.greetings[0]).node!
  const events: Event[] = []
  const collect = (s: Stream.Stream<Event, unknown>) =>
    Effect.runPromiseExit(Stream.runForEach(s, (e) => Effect.sync(() => void events.push(e))))
  let exit = await collect(S.perform({ kind: "advance", parent: root.id, input: { text: "我看了看四周。⦅小心⦆" } }))
  if (demand) {
    const node = events.flatMap((e) => (e.kind === "change" && e.node ? [e.node] : [])).at(-1)!
    events.length = 0
    current = scripted("record")
    exit = await collect(
      S.perform({ kind: "runStage", node: node.id, stage: "theater", product: ProductId.make("inner") }),
    )
  }
  return { events, exit, S }
}

const calls = (es: readonly Event[]) => es.filter((e) => e.kind === "call")
const stages = (es: readonly Event[]) => es.filter((e) => e.kind === "stage")

test("concurrent decision responses retain their request attempt and phase", async () => {
  const events = await Effect.runPromise(
    Stream.runCollect(
      emitting(
        (emit) =>
          Effect.sync(() => {
            const observe = emit.observe("record", "decision")
            const first = {}
            const second = {}
            observe({ kind: "request", url: "https://example.test/first" }, "decision", first)
            observe({ kind: "request", url: "https://example.test/second" }, "decision", second)
            observe({ kind: "response", status: 500, ms: 2 }, "decision", second)
            observe({ kind: "response", status: 200, ms: 3 }, "decision", first)
          }),
        () => {},
      ),
    ),
  )
  assert.deepEqual(
    events.map((e) => e.kind === "exchange" && [e.phase, e.via, e.attempt]),
    [
      ["record", "decision", 1],
      ["record", "decision", 2],
      ["record", "decision", 2],
      ["record", "decision", 1],
    ],
  )
})

test("a turn records every call it made", async () => {
  // a landed turn: one call per stage begun, none with a fault, each naming the model
  const ok = await run()

  assert.ok(Exit.isSuccess(ok.exit))
  const ran = new Set(stages(ok.events).map((e) => e.phase))
  for (const p of ["lookup", "narrate", "polish", "record"] as const) assert.ok(ran.has(p), p)
  assert.equal(calls(ok.events).length, stages(ok.events).length)
  for (const c of calls(ok.events)) {
    assert.equal(c.fault, undefined)
    assert.equal(c.model, "mock-model-id")
  }
})

test("a product asked for says so and what it asked, though its call fails", async () => {
  const asked = await run(undefined, true)
  assert.deepEqual(
    calls(asked.events).map((c) => [c.mode, c.asks?.map((p) => p.id), typeof c.at, !!c.fault]),
    [["demand", ["inner"], "number", true]],
  )
})

test("the output ceiling every stage sends is the model entry's own, and none when the entry names none", async () => {
  // the output ceiling every stage sends is the model entry's own, and none when the entry names none: a thinking model's
  // Reasoning counts toward output, so a harness default could starve the model of room for its reply.
  for (const ceiling of [3000, undefined]) {
    const seen = new Map<string, unknown>()
    const model = fake((o) => {
      const d = readStage(o)
      seen.set(d.phase, o.maxOutputTokens)
      return d.phase === "narrate" ? { text: "不是这样而是那样。".repeat(30) } : defaultAnswer(d, canned)
    })
    const S = makeSession({ card, rows: () => theatersOff, model: () => ({ ...model, maxOutputTokens: ceiling }) })
    const root = laid(S, card.greetings[0]).node!
    assert.ok(
      Exit.isSuccess(
        await Effect.runPromiseExit(
          Stream.runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "我看了看四周。⦅小心⦆" } })),
        ),
      ),
    )
    for (const p of ["lookup", "narrate", "polish", "record"]) assert.equal(seen.get(p), ceiling, `${p} ${ceiling}`)
  }
})

// A failed narration or on-demand theater fails its stream. A failure in lookup, polish or automatic record
// leaves a stage outcome on the node. The call trace carries the fault in both cases.
test("failed at each stage: the stage's call carries the fault; a stage the turn needs fails the stream", async () => {
  for (const [phase, demand, fails] of [
    ["lookup", false, false],
    ["narrate", false, true],
    ["polish", false, false],
    ["record", false, false],
    ["record", true, true],
  ] as const) {
    const { events, exit, S } = await run(phase, demand)
    const label = `${phase}${demand ? " (demand)" : ""}`
    assert.equal(calls(events).length, stages(events).length, label)
    if (!fails) {
      assert.ok(Exit.isSuccess(exit), label)
      assert.equal(S.log.nodes.get(S.log.head!)!.stages?.[phase]?.status, "failed", label)
      assert.equal(
        calls(events)
          .filter((c) => c.fault)
          .map((c) => c.phase)
          .join(),
        phase,
        label,
      )
      continue
    }
    assert.ok(Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause), label)
    const failed = calls(events).filter((c) => c.fault)
    assert.equal(failed.length, 1, label)
    const [c] = failed
    assert.equal(c.phase, phase, label)
    assert.equal(c.fault!.code, "upstream", label)
    assert.equal(c.model, "mock-model-id", label)
    // nothing runs after the failed call
    const after = events.slice(events.indexOf(c) + 1)
    assert.ok(
      after.every((e) => e.kind === "change"),
      `${label}: ${after.map((e) => e.kind).join(" ")}`,
    )
  }
})

test('HTTP-200 content-filter & empty-reply guards + Hat.deliver === "tool"', async () => {
  const streamFrom = <T>(chunks: readonly T[]) => {
    let idx = 0
    return new ReadableStream<T>({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++])
        else controller.close()
      },
    })
  }
  const v4Usage = {
    inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 35, text: 10, reasoning: 25 },
  }
  const baseFake = fake(() => ({ text: "ok" }))
  const customNarrateModel = (spec: {
    doStream?: (o: FakeCall) => Promise<{ stream: ReadableStream<unknown> }>
    prefill?: boolean
    tools?: boolean
  }): Model => ({
    ...baseFake,
    format: "gemini",
    prefill: spec.prefill ?? false,
    ...(spec.tools !== undefined && { tools: spec.tools }),
    model: Object.assign(Object.create(Object.getPrototypeOf(baseFake.model)), baseFake.model, {
      modelId: "gemini-2.5-pro",
      ...(spec.doStream && { doStream: spec.doStream }),
    }),
  })

  const collectEvents = async (s: Stream.Stream<Event, unknown>) => {
    const events: Event[] = []
    const exit = await Effect.runPromiseExit(Stream.runForEach(s, (e) => Effect.sync(() => void events.push(e))))
    return { events, exit }
  }

  // 1a. HTTP-200 content-filter blocked empty (`rawFinishReason: "PROHIBITED_CONTENT"`): fails with upstream 200 fault,
  // the turn's node failed with it and no prose
  {
    const M = customNarrateModel({
      doStream: async () => ({
        stream: streamFrom([
          { type: "stream-start", warnings: [] },
          {
            type: "finish",
            finishReason: { unified: "content-filter", raw: "PROHIBITED_CONTENT" },
            usage: v4Usage,
          },
        ]),
      }),
    })
    const S = makeSession({ card: chat, rows: () => theatersOff, model: () => M })
    const root = laid(S, { text: "Opening." }).node!
    const { events, exit } = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Tell me more." } }),
    )
    assert.ok(Exit.isFailure(exit))
    const blocked = S.log.nodes.get(S.log.head!)!
    assert.deepEqual([S.log.nodes.size, blocked.proseStatus, blocked.reply], [2, "failed", []])
    assert.equal(blocked.stages?.narrate?.code, "upstream")
    assert.equal(calls(events).length, 1)
    const [call] = calls(events)
    assert.equal(call.phase, "narrate")
    assert.equal(call.fault?.code, "upstream")
    assert.equal(call.fault?.status, 200)
    assert.equal(call.fault?.model, "gemini-2.5-pro")
    assert.match(call.fault?.message ?? "", /content-filter/)
    assert.match(call.fault?.message ?? "", /PROHIBITED_CONTENT/)
    assert.match(call.fault?.message ?? "", /output blocked empty/)
    assert.ok(call.trace && call.trace.length > 0)
    assert.equal(call.usage.input, 120)
  }

  // 1b. HTTP-200 content-filter mid-stream cutoff (`rawFinishReason: "SAFETY"` after 14 chars): names char count; the
  // part written lands as a truncated turn, its narrate failed with the reason, and the turn settles as any other
  {
    const partial = "The blade fell"
    const M = customNarrateModel({
      doStream: async () => ({
        stream: streamFrom([
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "0" },
          { type: "text-delta", id: "0", delta: partial },
          { type: "text-end", id: "0" },
          {
            type: "finish",
            finishReason: { unified: "content-filter", raw: "SAFETY" },
            usage: v4Usage,
          },
        ]),
      }),
    })
    const S = makeSession({ card: chat, rows: () => theatersOff, model: () => M })
    const root = laid(S, { text: "Opening." }).node!
    const { events, exit } = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Strike!" } }),
    )
    assert.ok(Exit.isSuccess(exit))
    assert.equal(S.log.nodes.size, 2)
    const cut = S.log.nodes.get(S.log.head!)!
    assert.deepEqual([cut.proseStatus, prose(cut), cut.stages?.narrate?.status], ["truncated", partial, "failed"])
    assert.match(cut.stages?.narrate?.error ?? "", /content-filter/)
    const [call] = calls(events)
    assert.equal(call.fault?.code, "upstream")
    assert.equal(call.fault?.status, 200)
    assert.match(call.fault?.message ?? "", /content-filter \(SAFETY\)/)
    assert.match(call.fault?.message ?? "", new RegExp(`cut off after ${partial.length} chars`))
    assert.equal(call.out, partial)
  }

  // 2a. HTTP-200 thinking-only + empty prose (`finishReason: "stop"`, `rawFinishReason: "STOP"`): fails with upstream 200 fault, no node saved
  {
    const M = customNarrateModel({
      doStream: async () => ({
        stream: streamFrom([
          { type: "stream-start", warnings: [] },
          { type: "reasoning-start", id: "r0" },
          { type: "reasoning-delta", id: "r0", delta: "Planning the scene carefully..." },
          { type: "reasoning-end", id: "r0" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "STOP" },
            usage: v4Usage,
          },
        ]),
      }),
    })
    const S = makeSession({ card: chat, rows: () => theatersOff, model: () => M })
    const root = laid(S, { text: "Opening." }).node!
    const { events, exit } = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Hello?" } }),
    )
    assert.ok(Exit.isFailure(exit))
    assert.deepEqual([S.log.nodes.size, S.log.nodes.get(S.log.head!)!.proseStatus], [2, "failed"])
    const [call] = calls(events)
    assert.equal(call.fault?.code, "upstream")
    assert.equal(call.fault?.status, 200)
    assert.match(call.fault?.message ?? "", /empty reply/)
    assert.match(call.fault?.message ?? "", /stop/)
    assert.match(call.fault?.message ?? "", /reasoning returned with no prose/)
  }

  // 2c. Player-initiated stop (`cut === true`) is NOT rejected by content-filter / empty-reply guard
  {
    const halt = makeSignal()
    const M = fake(() => ({ text: "First line. Second line. Third line.", delay: 10 }))
    const S = makeSession({
      card: chat,
      rows: () => theatersOff,
      model: (phase) => (phase === "narrate" ? M : scripted()),
    })
    const root = laid(S, { text: "Opening." }).node!
    const { exit } = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Speak." } }, halt.signal).pipe(
        Stream.tap((e) => Effect.sync(() => e.kind === "delta" && halt.send({ kind: "stop" }))),
      ),
    )
    assert.ok(Exit.isSuccess(exit))
    assert.equal(S.log.nodes.get(NodeId.make(1))?.proseStatus, "stopped")
  }

  // A length continuation sends the previous partial reply as its final assistant message.
  {
    let first = true
    const model = {
      ...fake(() => {
        const cut = first
        first = false
        return { text: cut ? "Partial reply" : " continued.", cut }
      }),
      prefill: true,
    }
    const session = makeSession({
      card: chat,
      rows: () => theatersOff,
      model: (phase) => (phase === "narrate" ? model : scripted()),
    })
    const root = laid(session, { text: "Opening." }).node!
    const { events, exit } = await collectEvents(
      session.perform({ kind: "advance", parent: root.id, input: { text: "Speak." } }),
    )
    assert.ok(Exit.isSuccess(exit))
    const narrations = calls(events).filter((c) => c.phase === "narrate")
    assert.equal(narrations.length, 2)
    const resumed = narrations[1]
    assert.deepEqual(resumed.msgs.at(-1), { role: "assistant", content: "Partial reply" })
    assert.equal(resumed.trace?.length, resumed.msgs.length)
    assert.equal(resumed.trace?.at(-1)?.index, resumed.msgs.length - 1)
    assert.equal(resumed.trace?.at(-1)?.wiredRole, "assistant")
  }

  // 3. Hat.deliver === "tool" fast-fails (`M.tools === false` and trailing assistant prefill) & skips `length` continuation
  {
    let upstreamCalls = 0
    const hats: Record<string, Hat> = {
      "tool-ok": {
        id: HatId.make("tool-ok"),
        name: "Tool Hat",
        toolChoice: "auto",
        deliver: "tool",
        narrate: { tail: [{ role: "user", text: "Deliver now." }] },
      },
      "tool-prefill": {
        id: HatId.make("tool-prefill"),
        name: "Bad Tool Prefill Hat",
        deliver: "tool",
        narrate: { tail: [{ role: "assistant", text: "Once upon a time" }] },
      },
    }
    let toolsCap = false
    let activeHat = "tool-ok"
    const M = () =>
      customNarrateModel({
        prefill: true,
        tools: toolsCap,
        doStream: async () => {
          upstreamCalls++
          return {
            stream: streamFrom([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "0" },
              { type: "text-delta", id: "0", delta: "Cut prose without prefill resume." },
              { type: "text-end", id: "0" },
              { type: "finish", finishReason: { unified: "length", raw: "MAX_TOKENS" }, usage: v4Usage },
            ]),
          }
        },
      })
    const S = makeSession({
      card: chat,
      rows: () => theatersOff,
      hat: (id) => hats[id],
      agents: () => wearing(activeHat),
      model: (phase) => (phase === "narrate" ? M() : scripted()),
    })
    const root = laid(S, { text: "Opening." }).node!

    // M.tools === false -> fails fast with clear ModelError before calling upstream
    const noToolsRes = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Try without tools." } }),
    )
    assert.ok(Exit.isFailure(noToolsRes.exit))
    assert.equal(upstreamCalls, 0)
    assert.match(String(Cause.squash(noToolsRes.exit.cause)), /hat deliver: tool requires native tool calling/)
    assert.equal(calls(noToolsRes.events).length, 1)
    assert.equal(calls(noToolsRes.events)[0]?.deliver, "tool") // the failed call still says how it asked

    // Trailing assistant prefill -> fails fast before calling upstream even when M.prefill === true
    toolsCap = true
    activeHat = "tool-prefill"
    const prefillRes = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Try with prefill." } }),
    )
    assert.ok(Exit.isFailure(prefillRes.exit))
    assert.equal(upstreamCalls, 0)
    assert.match(String(Cause.squash(prefillRes.exit.cause)), /hat deliver: tool cannot end in an assistant prefill/)
    assert.equal(calls(prefillRes.events).length, 1)

    // Valid tool hat + finishReason === "length" + M.prefill === true -> skips prefill continuation (1 call, not 2!)
    activeHat = "tool-ok"
    const lenRes = await collectEvents(S.perform({ kind: "advance", parent: root.id, input: { text: "Write scene." } }))
    assert.ok(Exit.isSuccess(lenRes.exit))
    // the two turns refused above stand as failed nodes before it
    assert.equal(
      S.log.nodes.get(S.log.head!)?.reply.find((part) => part.type === "text")?.text,
      "Cut prose without prefill resume.",
    )
    assert.equal(upstreamCalls, 1)
    assert.equal(calls(lenRes.events).filter((c) => c.phase === "narrate").length, 1)
    assert.equal(calls(lenRes.events)[0]?.deliver, "tool")
    assert.ok(JSON.stringify(calls(lenRes.events)[0]?.msgs[0]).includes("calling the narrative tool"))

    // 3b. End-to-end `deliver: "tool"` over `narrative({ text })` in streamed `narrate`
    const streamedArg = JSON.stringify({ text: "月光洒在屋檐上。" })
    let sawStreamNarrativeTool = false
    const toolModel = customNarrateModel({
      prefill: false,
      tools: true,
      doStream: async (o) => {
        assert.deepEqual(o.toolChoice, { type: "auto" })
        sawStreamNarrativeTool = Boolean(o.tools?.some((t) => t.name === "narrative"))
        return {
          stream: streamFrom([
            { type: "stream-start", warnings: [] },
            { type: "reasoning-start", id: "r0" },
            { type: "reasoning-delta", id: "r0", delta: "Composing narrative tool call..." },
            { type: "reasoning-end", id: "r0" },
            { type: "tool-input-start", id: "tc_1", toolName: "narrative" },
            { type: "tool-input-delta", id: "tc_1", delta: streamedArg.slice(0, 18) },
            { type: "tool-input-delta", id: "tc_1", delta: streamedArg.slice(18) },
            { type: "tool-input-end", id: "tc_1" },
            { type: "tool-call", toolCallId: "tc_1", toolName: "narrative", input: streamedArg },
            { type: "finish", finishReason: { unified: "tool-calls", raw: "STOP" }, usage: v4Usage },
          ]),
        }
      },
    })
    const toolSession = makeSession({
      card: chat,
      rows: () => theatersOff,
      hat: (id) => hats[id],
      agents: () => wearing("tool-ok"),
      model: (phase) => (phase === "narrate" ? toolModel : scripted()),
    })
    const toolRoot = laid(toolSession, { text: "Opening." }).node!
    const toolTurn = await collectEvents(
      toolSession.perform({ kind: "advance", parent: toolRoot.id, input: { text: "抬头看月亮。" } }),
    )
    assert.ok(Exit.isSuccess(toolTurn.exit))
    assert.equal(sawStreamNarrativeTool, true)
    const landedNode = toolSession.log.nodes.get(NodeId.make(1))!
    assert.equal(
      landedNode.reply
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join(""),
      "月光洒在屋檐上。",
    )
    // 3c. Unescaped quote (`call.invalid`) on normal completion: the prose streamed before the broken argument is what
    // was written, so it lands as a truncated turn with the reason on narrate, as any upstream cut after prose does
    const malformedToolModel = customNarrateModel({
      prefill: false,
      tools: true,
      doStream: async () => ({
        stream: streamFrom([
          { type: "stream-start", warnings: [] },
          { type: "tool-input-start", id: "tc_bad", toolName: "narrative" },
          { type: "tool-input-delta", id: "tc_bad", delta: '{"text": "She said "hello" then left."}' },
          { type: "tool-input-end", id: "tc_bad" },
          {
            type: "tool-call",
            toolCallId: "tc_bad",
            toolName: "narrative",
            input: '{"text": "She said "hello" then left."}',
          },
          { type: "finish", finishReason: { unified: "tool-calls", raw: "STOP" }, usage: v4Usage },
        ]),
      }),
    })
    const malformedSession = makeSession({
      card: chat,
      rows: () => theatersOff,
      hat: (id) => hats[id],
      agents: () => wearing("tool-ok"),
      model: (phase) => (phase === "narrate" ? malformedToolModel : scripted()),
    })
    const malRoot = laid(malformedSession, { text: "Opening." }).node!
    const malTurn = await collectEvents(
      malformedSession.perform({ kind: "advance", parent: malRoot.id, input: { text: "Say hello." } }),
    )
    assert.ok(Exit.isSuccess(malTurn.exit))
    const malNode = malformedSession.log.nodes.get(NodeId.make(1))!
    assert.deepEqual([malNode.proseStatus, prose(malNode)], ["truncated", "She said "])
    assert.match(malNode.stages?.narrate?.error ?? "", /malformed narrative tool arguments/)
    const malCall = calls(malTurn.events).find((c) => c.phase === "narrate")!
    assert.match(malCall.fault?.message ?? "", /malformed narrative tool arguments/)
    assert.equal(malCall.usage.input, 120)

    // 3d. The hat's wrap (#220): `auto` answered in plain text lands; the outer shell is
    // what is sent, the context is in the description, and the call reports the tool and the wrap
    const wrapHats: Record<string, Hat> = {
      wrap: {
        id: HatId.make("wrap"),
        name: "Wrap",
        deliver: "tool",
        toolChoice: "auto",
        wrap: true,
        tool: { name: "actual_content", description: "Context:\n{{context}}" },
        narrate: { lead: [{ role: "system", text: "SHELL" }], tail: [{ role: "user", text: "Go, {{tool}}." }] },
      },
      "wrap-prefill": {
        id: HatId.make("wrap-prefill"),
        name: "Wrap Prefill",
        deliver: "tool",
        wrap: true,
        narrate: { lead: [{ role: "user", text: "U" }], tail: [{ role: "assistant", text: "Once" }] },
      },
      "wrap-silent": { id: HatId.make("wrap-silent"), name: "Wrap Silent", deliver: "tool", wrap: true },
    }
    const seen: FakeCall[] = []
    let wrapHat = "wrap"
    const wrapModel = () =>
      customNarrateModel({
        prefill: true,
        tools: true,
        doStream: async (o) => {
          seen.push(o)
          return {
            stream: streamFrom([
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "0" },
              { type: "text-delta", id: "0", delta: "Plain prose under auto." },
              { type: "text-end", id: "0" },
              { type: "finish", finishReason: { unified: "stop", raw: "STOP" }, usage: v4Usage },
            ]),
          }
        },
      })
    const wrapSession = makeSession({
      card: chat,
      rows: () => theatersOff,
      hat: (id) => wrapHats[id],
      agents: () => wearing(wrapHat),
      model: (phase) => (phase === "narrate" ? wrapModel() : scripted()),
    })
    const wrapRoot = laid(wrapSession, { text: "Opening." }).node!
    const wrapTurn = await collectEvents(
      wrapSession.perform({ kind: "advance", parent: wrapRoot.id, input: { text: "Look up." } }),
    )
    assert.ok(Exit.isSuccess(wrapTurn.exit))
    assert.equal(
      wrapSession.log.nodes.get(NodeId.make(1))?.reply.find((p) => p.type === "text")?.text,
      "Plain prose under auto.",
    )
    const turnReq = seen.at(-1)!
    assert.deepEqual(turnReq.toolChoice, { type: "auto" })
    assert.deepEqual(
      turnReq.prompt.map((m) => m.role),
      ["system", "user"],
    )
    const turnTool = turnReq.tools?.find((t) => t.type === "function")
    assert.ok(turnTool?.type === "function")
    assert.equal(turnTool.name, "actual_content")
    assert.ok(turnTool.description?.startsWith('Context:\n<message role="system">'))
    assert.ok(turnTool.description?.includes('<message role="user">\n<input>\nLook up.\n</input>\n</message>'))
    assert.ok(turnTool.description?.includes("by calling the actual_content tool"))
    assert.ok(!JSON.stringify(turnReq.prompt).includes("cacheControl"))
    const turnCall = calls(wrapTurn.events).find((c) => c.phase === "narrate")!
    assert.ok(turnCall.wrap)
    assert.equal(turnCall.tool?.description, turnTool.description)
    assert.deepEqual(
      turnCall.msgs.map((m) => m.content),
      ["SHELL", "Go, actual_content."],
    )
    // the outer shell ending on the assistant is refused before any request
    const before = seen.length
    wrapHat = "wrap-prefill"
    const pre = await collectEvents(
      wrapSession.perform({ kind: "advance", parent: wrapRoot.id, input: { text: "Again." } }),
    )
    assert.ok(Exit.isFailure(pre.exit))
    assert.match(String(Cause.squash(pre.exit.cause)), /cannot end in an assistant prefill/)
    assert.equal(seen.length, before)
  }

  // 4. Structured `obj()` stage (`direct`) with live `emit.observe` preserves `PROHIBITED_CONTENT` & `usage` on HTTP 200
  {
    const recordSession = makeSession({
      execution: () => ({ record: "direct" }),
      card: chat,
      rows: () => theatersOff,
      model: (phase, onExchange) =>
        phase === "record"
          ? bind(
              {
                id: "g/record",
                format: "gemini",
                endpoint: { url: "https://generativelanguage.googleapis.com", resolution: "format-default" },
                credential: { type: "api_key", key: "AIzaSyTest0123456789abcdef" },
                model: "gemini-2.5-flash",
                capabilities: { structured: "tool" },
              },
              {
                onExchange,
                fetch: async () =>
                  Response.json({
                    candidates: [{ content: { role: "model", parts: [] }, finishReason: "PROHIBITED_CONTENT" }],
                    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 0, totalTokenCount: 12 },
                  }),
              },
            )
          : scripted(),
    })
    const r0 = laid(recordSession, { text: "Opening." }).node!
    const recordTurn = await collectEvents(
      recordSession.perform({ kind: "advance", parent: r0.id, input: { text: "Speak." } }),
    )
    // record's failure is an outcome on the node; the turn goes on
    assert.ok(Exit.isSuccess(recordTurn.exit))
    assert.equal(recordSession.log.nodes.get(NodeId.make(1))?.stages?.record?.status, "failed")
    const recordCall = calls(recordTurn.events).find((c) => c.phase === "record")!
    assert.match(recordCall.fault?.message ?? "", /PROHIBITED_CONTENT/)
    assert.equal(recordCall.usage.input, 12)
    const recordEx = recordTurn.events.find(
      (e) => e.kind === "exchange" && e.phase === "record" && e.exchange.kind === "response",
    )
    assert.ok(recordEx && recordEx.kind === "exchange" && recordEx.exchange.kind === "response")
    assert.match(recordEx.exchange.error ?? "", /PROHIBITED_CONTENT/)
  }

  // 5. Hat tool handshake fast-fails when `M.tools === false`
  {
    const handshakeHat: Hat = {
      id: HatId.make("hs-hat"),
      name: "Handshake Hat",
      narrate: {
        head: [{ role: "tool", toolName: "boot_ctx", text: "ok" }],
      },
      review: {
        head: [{ role: "tool", toolName: "audit_ctx", text: "ok" }],
      },
    }
    let toolsEnabled = false
    let polishToolsEnabled = false
    const richCard = {
      ...chat,
      names: { char: "Lin" },
      guard: ["Never break character."],
      lexicon: [{ id: "phrase", pattern: "发白", tag: "cliche" as const }],
      theaters: [
        {
          id: ProductId.make("notes"),
          text: "Record scene.",
          on: true,
        },
      ],
    }
    const S = makeSession({
      card: richCard,
      rows: () => theatersOff,
      hat: (id) => (id === handshakeHat.id ? handshakeHat : undefined),
      agents: () => wearing(handshakeHat.id),
      model: (phase) => ({
        ...fake((o) => {
          const doc = readStage(o)
          if (doc.phase === "narrate")
            return { text: `${"夜雨落在廊檐青石上，风声穿过竹林。".repeat(14)}他的指节发白。` }
          return defaultAnswer(doc, { notes: "Recorded." })
        }),
        tools: phase === "polish" ? polishToolsEnabled : toolsEnabled,
      }),
    })
    const root = laid(S, { text: "Opening." }).node!
    const blockedTurn = await collectEvents(S.perform({ kind: "advance", parent: root.id, input: { text: "Speak." } }))
    assert.ok(Exit.isFailure(blockedTurn.exit))
    assert.match(
      String(Cause.squash(blockedTurn.exit.cause)),
      /hat tool handshake requires native tool calling on this connection/,
    )

    toolsEnabled = true
    const blockedPolish = await collectEvents(
      S.perform({ kind: "advance", parent: root.id, input: { text: "Speak." } }),
    )
    assert.ok(Exit.isSuccess(blockedPolish.exit))
    assert.equal(S.log.nodes.get(S.log.head!)?.stages?.polish?.status, "failed")
    assert.match(
      calls(blockedPolish.events).find((c) => c.phase === "polish")?.fault?.message ?? "",
      /hat tool handshake/,
    )

    polishToolsEnabled = true
    const okTurn = await collectEvents(S.perform({ kind: "advance", parent: root.id, input: { text: "Speak." } }))
    assert.ok(Exit.isSuccess(okTurn.exit))
    const polishCall = calls(okTurn.events).find((c) => c.phase === "polish")!
    assert.ok(polishCall.msgs.some((m) => m.role === "tool"))
  }
})
