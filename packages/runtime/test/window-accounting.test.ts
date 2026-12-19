// One preparation for every narrate request (#350, capabilities/narrate-request.ts): the recent transcript held to the
// player's ceiling as it is read and the whole request held to the model's context as it goes out, the cut at the
// later of the two. Asserted on what the fake provider was sent, the reading the call carries (what the Inspector
// reads) and what a preview shows: review B's counterexamples (reasoning sent back, a truncation's continuation, a
// giant line, a `when` fiction never active), a passage's opening, a preview cutting as the send does, the first
// reading only ever loosening the second, and the reading carried on every way a call ends.
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, type FakeCall, type FakeReply, type Message, type Model } from "@effect-tavern/provider"
import { Effect, Exit, Schema, Stream } from "effect"
import { test } from "vite-plus/test"
import { assemble, prepareCard } from "../src/assembly.ts"
import { RequestReading, windowBudget, type WindowBudget } from "../src/budget.ts"
import type { Card } from "../src/card.ts"
import { inputComposition, inputTotal, type InputComposition } from "../src/composition.ts"
import { makeDerived } from "../src/derived.ts"
import { NodeId, StoryId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Event, type Events } from "../src/session.ts"
import { tokens } from "../src/tokens.ts"
import type { MessageTrace } from "../src/trace.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat, theatersOff } from "./cards/index.ts"

type Call = Extract<Event, { kind: "call" }>
const go = (events: Events) => Effect.runPromise(outcome(events))
const historyOf = (msgs: readonly unknown[], traces: readonly MessageTrace[]) =>
  traces.filter((t) => t.zone === "history").map((t) => msgs[t.index])
/** What a call's request carries as it was sent, read by the one meter. */
const sentInput = (c: Call): InputComposition => inputComposition({ messages: c.msgs, traces: c.trace! })
const PIER = "The mist thickens around the stone pier. "

/** A chat story under a budget the test moves, its narrate model the test's, every call kept. */
const story = (o: { narrate: (call: FakeCall, n: number) => FakeReply; model?: Partial<Model>; card?: Card }) => {
  const declared: { contextTokens?: number; maxOutputTokens?: number } = {}
  let ceiling: number | null = null
  const budget = (): WindowBudget => windowBudget(declared, { install: { ceiling } })
  let n = 0
  const narrate: Model = {
    ...fake((call) => {
      const d = readStage(call)
      return d.phase === "narrate" ? o.narrate(call, n++) : defaultAnswer(d)
    }),
    ...o.model,
  }
  const card = o.card ?? chat
  const S = makeSession({ card, rows: () => theatersOff, model: () => narrate, window: () => ({ budget: budget() }) })
  const calls: Call[] = []
  const send = async (parent: NodeId, text: string, signal?: ReturnType<typeof makeSignal>) => {
    const before = calls.length
    const exit = await Effect.runPromiseExit(
      Stream.runForEach(S.perform({ kind: "advance", parent, input: { text } }, signal?.signal), (e) =>
        Effect.sync(() => {
          if (e.kind === "call" && e.phase === "narrate") calls.push(e)
          if (signal && e.kind === "stage" && e.phase === "narrate") signal.send({ kind: "stop" })
        }),
      ),
    )
    return { exit, narrated: calls.slice(before), head: S.log.head! }
  }
  const preview = (parent: NodeId, text: string) => {
    const p = previewNarrate({
      card,
      rows: theatersOff,
      connection: { format: narrate.format, prefill: narrate.prefill, reasoningBack: narrate.reasoningBack ?? false },
      budget: budget(),
      facet: "story",
      storyId: StoryId.make(1),
      branchHead: null,
      storyPath: Log.chain(S.log, parent),
      nodeId: parent,
      input: { text },
    })
    assert.ok(p.facet === "story")
    return p
  }
  const standing = () => S.standing(theatersOff, undefined, { budget: budget() }).window
  const grow = async (turns: number) => {
    let parent = laid(S, { text: "The pier." }).node!.id
    for (let i = 1; i <= turns; i++)
      parent = (await go(S.perform({ kind: "advance", parent, input: { text: `Turn ${i}.` } }))).id
    return parent
  }
  return {
    S,
    calls,
    declared,
    setCeiling: (c: number | null) => void (ceiling = c),
    send,
    preview,
    standing,
    grow,
  }
}
const scene = () => ({ text: PIER.repeat(4) })

test("a preview and the turn sent make one request: the same cut, the same reading, within the model's context", async () => {
  const t = story({ narrate: scene })
  const parent = await t.grow(5)
  // a model that declares no context binds nothing: the whole epoch, no fit to speak of
  const open = t.preview(parent, "雾".repeat(400))
  assert.deepEqual(
    [open.reading.window.cut.binds, open.reading.window.cut.cutAfter, open.reading.window.fit],
    ["none", undefined, { room: null, over: 0 }],
  )
  // a context that holds the short request whole, and a little more
  const short = t.preview(parent, "Turn 6.")
  const context = inputTotal(short.reading.input) + 50
  t.declared.contextTokens = context
  const roomy = t.preview(parent, "Turn 6.")
  assert.deepEqual([roomy.reading.window.cut.binds, roomy.reading.window.fit], ["none", { room: 50, over: 0 }])
  // the turn's own line is no part of the baseline: only the request's reading sees it; this one takes half the history
  const line = "雾".repeat(Math.ceil((short.reading.input.history / 2 + 50) / 1.25))
  const long = t.preview(parent, line)
  const { cut, fit } = long.reading.window
  assert.ok(cut.binds === "model" && cut.cutAfter !== undefined && cut.tokens > 0, "the long line cuts, not all")
  assert.ok(cut.outside > 0 && fit.over === 0 && inputTotal(long.reading.input) <= context)
  assert.equal(fit.room, context - inputTotal(long.reading.input))
  assert.ok(long.reading.input.turn >= tokens(line))
  const outside = long.omitted.find((o) => o.reason === "outside_window")
  assert.ok(outside && outside.detail?.includes(`${cut.outside} turns`))
  assert.deepEqual(
    long.diagnostics.map((d) => d.code).filter((c) => c === "over_capacity"),
    [],
  )

  // the turn sent with that line carries the history the preview showed, and reads the same
  const [sent] = (await t.send(parent, line)).narrated
  assert.deepEqual(historyOf(sent.msgs, sent.trace!), historyOf(long.messages, long.traces))
  assert.deepEqual(sent.reading, long.reading)
  assert.deepEqual(sentInput(sent), long.reading.input, "the reading is the request as it went out")
  assert.deepEqual(Schema.decodeUnknownSync(RequestReading)(JSON.parse(JSON.stringify(sent.reading))), sent.reading)
})

test("a turn's reasoning sent back is history as it goes out: the model's bound counts it, the player's does not", async () => {
  const thought = "思".repeat(300)
  const t = story({ narrate: () => ({ text: PIER, reasoning: thought }), model: { reasoningBack: true } })
  const parent = await t.grow(3)
  const free = t.preview(parent, "Turn 4.")
  const wireHistory = free.reading.input.history
  assert.ok(wireHistory >= free.reading.window.cut.tokens + 3 * tokens(thought), "each turn's reasoning rides it")
  // room for the history as it is read, not as it goes out
  const context = inputTotal(free.reading.input) - wireHistory + free.reading.window.cut.tokens + 10
  t.declared.contextTokens = context
  const [sent] = (await t.send(parent, "Turn 4.")).narrated
  assert.ok(inputTotal(sentInput(sent)) <= context, `${inputTotal(sentInput(sent))} sent into ${context}`)
  assert.equal(sent.reading?.window.cut.binds, "model")
  assert.deepEqual(sent.reading?.input, sentInput(sent))
  assert.deepEqual(t.preview(parent, "Turn 4.").reading, sent.reading)
})

test("a truncation's continuation is prepared again: the prose written is input, the history gives way, never it", async () => {
  const written = "雾".repeat(200)
  let cutNext = false
  const t = story({
    narrate: () => {
      if (!cutNext) return scene()
      cutNext = false
      return { text: written, cut: true }
    },
    model: { prefill: true },
  })
  const parent = await t.grow(8)
  const dry = t.preview(parent, "Turn 6.")
  // the first request fits with less to spare than the prose it will write
  const context = inputTotal(dry.reading.input) + 100
  t.declared.contextTokens = context
  cutNext = true
  const { narrated, head, exit } = await t.send(parent, "Turn 6.")
  assert.ok(Exit.isSuccess(exit))
  const [first, second] = narrated
  assert.equal(narrated.length, 2)
  assert.deepEqual(second.msgs.at(-1), { role: "assistant", content: written })
  assert.equal(second.trace?.at(-1)?.subzone, "continuation")
  for (const c of [first, second]) {
    assert.ok(inputTotal(sentInput(c)) <= context, `${inputTotal(sentInput(c))} sent into ${context}`)
    assert.deepEqual(c.reading?.input, sentInput(c))
  }
  assert.ok(second.reading!.input.tail >= tokens(written))
  assert.ok(second.reading!.window.cut.outside > first.reading!.window.cut.outside, "the history gave way")
  assert.ok(t.S.log.nodes.get(head)!.reply.some((p) => p.type === "text" && p.text.startsWith(written)))
})

test("a line no context holds goes out all the same, its reading saying the history is gone and by how much it is over", async () => {
  const t = story({ narrate: scene, model: { maxOutputTokens: 500 } })
  const parent = await t.grow(3)
  t.declared.contextTokens = 1_500
  t.declared.maxOutputTokens = 500
  const line = "雾".repeat(3_000)
  const shown = t.preview(parent, line)
  const { narrated, exit } = await t.send(parent, line)
  assert.ok(Exit.isSuccess(exit), "never refused: an estimate is no tokenizer")
  const [sent] = narrated
  const total = inputTotal(sentInput(sent))
  assert.deepEqual(sent.reading?.window.cut.binds, "model")
  assert.deepEqual([sent.reading?.window.cut.tokens, sent.reading?.input.history], [0, 0])
  assert.deepEqual(sent.reading?.window.fit, { room: 0, over: total - 1_000 })
  assert.deepEqual(shown.reading, sent.reading)
  assert.deepEqual(shown.diagnostics.find((d) => d.code === "over_capacity")?.level, "warn")
})

test("a passage's opening carries no history and is held to the model all the same", async () => {
  const clock = (value: number) => ({ op: "replace" as const, path: "/clock", value })
  const { heading: _heading, ...bare } = chat
  const card: Card = {
    ...bare,
    fiction: [{ id: "lore", role: "system", text: "雾".repeat(2_000) }],
    state: {
      schema: { type: "object", properties: { clock: { type: "integer", minimum: 0 } }, required: ["clock"] },
      initial: { clock: 0 },
    },
    passages: [{ when: { path: "clock", op: "gte", value: 1 }, note: "new dawn", boundary: true, patches: [clock(0)] }],
  }
  const calls: Call[] = []
  const S = makeSession({
    card,
    rows: () => theatersOff,
    model: () => fake((o) => defaultAnswer(readStage(o), { state: { clock: 1 }, events: [] })),
    window: () => ({ budget: windowBudget({ contextTokens: 1_000 }) }),
  })
  const root = laid(S, { text: "old dawn" }).node!
  await Effect.runPromise(
    Stream.runForEach(S.perform({ kind: "advance", parent: root.id, input: { text: "old day" } }), (e) =>
      Effect.sync(() => {
        if (e.kind === "call" && e.phase === "narrate") calls.push(e)
      }),
    ),
  )
  assert.equal(calls.length, 2, "the turn, then the passage's opening")
  const opening = calls[1]
  assert.match(JSON.stringify(opening.msgs), /new dawn/)
  assert.equal(opening.reading?.input.history, 0)
  assert.deepEqual([opening.reading.window.cut.tokens, opening.reading.window.cut.outside], [0, 0])
  assert.deepEqual(opening.reading.window.fit, { room: 0, over: inputTotal(sentInput(opening)) - 1_000 })
})

test("the baseline reads what is active at the path: a `when` fiction never met costs nothing until it is", () => {
  const state: Card["state"] = {
    schema: { type: "object", properties: { alarm: { type: "boolean" } }, required: ["alarm"] },
    initial: { alarm: false },
  }
  const sandboxless = (fiction: Card["fiction"]) => {
    const A = assemble(prepareCard({ ...chat, fiction, state }, 0), theatersOff)
    return makeDerived(
      () => A,
      () => ({ budget: windowBudget({ contextTokens: 1_300 }) }),
    )
  }
  const alarm = {
    id: "alarm",
    role: "system" as const,
    text: "警".repeat(3_000),
    when: { path: "alarm", is: true },
  }
  const turn = (id: number, sounds: boolean, parent?: number): Turn => ({
    id: NodeId.make(id),
    parent: parent === undefined ? null : NodeId.make(parent),
    input: { text: `line ${id}` },
    deliveries: [],
    read: [],
    proseStatus: "generated",
    reply: [{ type: "text", text: PIER }],
    theaters: {},
    record: { patches: sounds ? [{ op: "replace", path: "/alarm", value: true }] : [], events: [] },
  })
  const quiet = [turn(0, false), turn(1, false, 0)]
  const [without, withAlarm] = [sandboxless([]), sandboxless([alarm])]
  const read = (d: ReturnType<typeof sandboxless>, path: readonly Turn[]) => d.at(path).window().reading
  assert.deepEqual(read(withAlarm, quiet), read(without, quiet), "never met, as if it were not written")
  assert.equal(read(withAlarm, quiet).window.cut.outside, 0, "the greeting and the turns stay")
  // the alarm sounds: the next request carries it, and the baseline says so
  const loud = [turn(0, false), turn(2, true, 0)]
  const sounded = read(withAlarm, loud)
  assert.ok(sounded.input.head >= read(without, loud).input.head + tokens(alarm.text) - 1)
  assert.ok(sounded.window.fit.over > 0 && sounded.window.cut.tokens === 0)
})

const grown = story({ narrate: scene })
const head = await grown.grow(8)
it.prop(
  "the first reading only ever loosens the second: a turn's request cuts at least as much as the baseline before it",
  {
    ceiling: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_500 }))),
    context: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 3_000 }))),
    line: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_500 })),
  },
  ({ ceiling, context, line }) => {
    const t = grown
    t.setCeiling(ceiling)
    if (context === null) delete t.declared.contextTokens
    else t.declared.contextTokens = context
    const base = t.standing()
    const asked = t.preview(head, "雾".repeat(line) || "Wait.")
    assert.equal(base.window.reading, "baseline")
    assert.ok(
      asked.reading.window.cut.outside >= base.window.cut.outside,
      `${asked.reading.window.cut.outside} after the baseline's ${base.window.cut.outside}`,
    )
    assert.ok(asked.reading.window.cut.tokens <= base.window.cut.tokens)
  },
)

test("a narrate call carries its reading however it ends: failed, blocked, or stopped before it was sent", async () => {
  const outcomes: Record<string, (call: FakeCall) => FakeReply> = {
    failed: () => {
      throw new Error("upstream down")
    },
    blocked: () => ({ text: "", finishReason: "content-filter", rawFinishReason: "SAFETY" }),
  }
  for (const [label, narrate] of Object.entries(outcomes)) {
    let fail = false
    const t = story({ narrate: (c) => (fail ? narrate(c) : scene()) })
    const parent = await t.grow(2)
    t.declared.contextTokens = 100_000
    fail = true
    const shown = t.preview(parent, "Turn 3.")
    const { narrated, exit } = await t.send(parent, "Turn 3.")
    assert.ok(Exit.isFailure(exit), label)
    const [c] = narrated
    assert.ok(c.fault, label)
    assert.deepEqual(c.reading, shown.reading, label)
    assert.deepEqual(c.reading?.input, sentInput(c), label)
  }
  const t = story({ narrate: scene })
  const parent = await t.grow(2)
  const shown = t.preview(parent, "Turn 3.")
  const { narrated } = await t.send(parent, "Turn 3.", makeSignal())
  const stopped = narrated.at(-1)!
  assert.deepEqual(stopped.reading, shown.reading, "stopped before its request was sent, it still says what it was")
})

test("the output cap a call states is the one its budget reserves: the entry's own, none when it declares none", async () => {
  for (const [cap, reserved] of [
    [3_000, 3_000],
    [undefined, null],
    [0, null],
    [Number.NaN, null],
    [2_500.7, 2_500],
  ] as const) {
    const seen: unknown[] = []
    const t = story({
      narrate: (call) => (seen.push(call.maxOutputTokens), scene()),
      model: { maxOutputTokens: cap },
    })
    t.declared.maxOutputTokens = cap
    const parent = await t.grow(1)
    const [sent] = (await t.send(parent, "Turn 2.")).narrated
    assert.equal(seen.at(-1), reserved ?? undefined, String(cap))
    assert.equal(sent.reading?.window.budget.model.output, reserved, String(cap))
    assert.equal(windowBudget({ maxOutputTokens: cap }).model.output, reserved)
  }
})

test("a message counts the same as the history entry it stands in and as the request it lands in", () => {
  const msg = (content: string): Message => ({ role: "system", content })
  const messages = [msg("雾".repeat(8)), msg("a".repeat(10)), msg("雾".repeat(4)), msg("b".repeat(20))]
  const traces = (["head", "history", "input", "tail"] as const).map((zone, index) => ({ index, zone, spans: [] }))
  const description = "Write the scene.<context>雾雾雾雾</context>"
  const start = description.indexOf("<context>")
  const c = inputComposition({
    messages,
    traces: traces as unknown as MessageTrace[],
    tool: { name: "narrate", description, param: "prose" },
    wrap: {
      messages: [msg("雾".repeat(4))],
      traces: [{ index: 0, zone: "head", spans: [] }] as unknown as MessageTrace[],
      context: { start, end: description.length },
    },
  })
  assert.deepEqual(c, {
    head: tokens("雾".repeat(8)) + tokens("雾".repeat(4)),
    history: tokens("a".repeat(10)),
    turn: tokens("雾".repeat(4)),
    tail: tokens("b".repeat(20)),
    tool: tokens(["narrate", "Write the scene.", "prose"].join("\n")),
  })
  assert.equal(inputTotal(c), c.head + c.history + c.turn + c.tail + c.tool)
})
