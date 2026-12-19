// The recent transcript's window is a deterministic projection of the path and the player's ceiling (#350, derived.ts
// `window`, projection.ts `resolveDeterministicWindow`): a story's view, a preview and the narrate call sent stand on
// one cut, and nothing about the narrate model (its output cap, its hat, its reasoning sent back, its format) moves
// it. Asserted on what the fake provider was sent, the window the call carries (what the
// Inspector reads) and what a preview shows, however the call ends. Whether a request fits the model is the upstream's
// to say: nothing here checks it.
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Effect, Exit, Schema, Stream } from "effect"
import { test } from "vite-plus/test"
import { windowBudget, WindowView } from "../src/budget.ts"
import type { Card } from "../src/card.ts"
import type { Hat } from "../src/fragment.ts"
import { HatId, NodeId, StoryId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Event, type Events } from "../src/session.ts"
import type { MessageTrace } from "../src/trace.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat, theatersOff } from "./cards/index.ts"

type Call = Extract<Event, { kind: "call" }>
const go = (events: Events) => Effect.runPromise(outcome(events))
const historyOf = (msgs: readonly unknown[], traces: readonly MessageTrace[]) =>
  traces.filter((t) => t.zone === "history").map((t) => msgs[t.index])
/** The nodes a request's history stands for, whatever form it went out in. */
const historyNodes = (traces: readonly MessageTrace[]) =>
  traces.filter((t) => t.zone === "history").map((t) => [t.source?.label, t.source?.nodeId])
const PIER = "The mist thickens around the stone pier. "
const HAT: Hat = { id: HatId.make("h"), name: "H", narrate: { head: [{ role: "system", text: "雾".repeat(300) }] } }

/** A chat story under a ceiling the test moves, its narrate model the test's and worn as the test says, every narrate
 *  call kept. */
const story = (o: { narrate: (call: FakeCall, n: number) => FakeReply; model?: Partial<Model>; card?: Card }) => {
  let ceiling: number | null = null
  const budget = () => windowBudget({ install: { ceiling } })
  let n = 0
  let worn: Partial<Model> = o.model ?? {}
  const base = fake((call) => {
    const d = readStage(call)
    return d.phase === "narrate" ? o.narrate(call, n++) : defaultAnswer(d)
  })
  const narrateModel = (): Model => ({ ...base, ...worn })
  const card = o.card ?? chat
  const S = makeSession({
    card,
    rows: () => theatersOff,
    model: (phase) => (phase === "narrate" ? narrateModel() : base),
    hat: (id) => (id === HAT.id ? HAT : undefined),
    budget,
  })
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
    const m = narrateModel()
    const p = previewNarrate({
      card,
      rows: theatersOff,
      connection: { format: m.format, prefill: m.prefill, reasoningBack: m.reasoningBack ?? false },
      ...(m.hat === HAT.id && { hat: HAT }),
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
  const standing = () => S.standing(theatersOff, undefined, budget()).window
  const grow = async (turns: number) => {
    let parent = laid(S, { text: "The pier." }).node!.id
    for (let i = 1; i <= turns; i++)
      parent = (await go(S.perform({ kind: "advance", parent, input: { text: `Turn ${i}.` } }))).id
    return parent
  }
  return {
    S,
    calls,
    setCeiling: (c: number | null) => void (ceiling = c),
    wear: (m: Partial<Model>) => void (worn = m),
    send,
    preview,
    standing,
    grow,
  }
}
const scene = () => ({ text: PIER.repeat(4), reasoning: "思".repeat(60) })

test("one cut: the story's view, a preview and the turn sent stand on it", async () => {
  const t = story({ narrate: scene })
  const parent = await t.grow(8)
  t.setCeiling(Math.floor(t.standing().cut.tokens / 2))
  const view = t.standing()
  assert.ok(view.cut.outside > 0 && view.cut.cutAfter !== undefined && view.cut.tokens > 0, "the ceiling cuts")
  const shown = t.preview(parent, "Turn 9.")
  assert.deepEqual(shown.story.window, view)
  const outside = shown.omitted.find((o) => o.reason === "outside_window")
  assert.ok(outside?.detail?.includes(`${view.cut.outside} turns`))

  const [sent] = (await t.send(parent, "Turn 9.")).narrated
  assert.deepEqual(historyOf(sent.msgs, sent.trace!), historyOf(shown.messages, shown.traces))
  assert.deepEqual(sent.window, view)
  assert.deepEqual(Schema.decodeUnknownSync(WindowView)(JSON.parse(JSON.stringify(sent.window))), sent.window)
})

test("nothing about the narrate model moves the window: its output cap, hat, reasoning sent back, format", async () => {
  const seen: unknown[] = []
  const t = story({ narrate: (call) => (seen.push(call.maxOutputTokens), scene()) })
  const parent = await t.grow(8)
  t.setCeiling(Math.floor(t.standing().cut.tokens / 2))
  const view = t.standing()
  const wears: Partial<Model>[] = [
    {},
    { maxOutputTokens: 100_000 },
    { hat: HAT.id },
    { reasoningBack: true },
    { format: "anthropic" },
    { format: "gemini", reasoningBack: true, maxOutputTokens: 512, hat: HAT.id },
  ]
  let nodes: unknown
  for (const m of wears) {
    const label = JSON.stringify(m)
    t.wear(m)
    const shown = t.preview(parent, "Turn 9.")
    const [sent] = (await t.send(parent, "Turn 9.")).narrated
    for (const w of [shown.story.window, sent.window]) assert.deepEqual(w, view, label)
    assert.deepEqual(historyOf(sent.msgs, sent.trace!), historyOf(shown.messages, shown.traces), label)
    nodes ??= historyNodes(sent.trace!)
    assert.deepEqual(historyNodes(sent.trace!), nodes, label)
    assert.deepEqual(historyNodes(shown.traces), nodes, label)
    // the call states the entry's own output cap, and nothing reserves it
    assert.equal(seen.at(-1), m.maxOutputTokens, label)
  }
})

const grown = story({ narrate: scene })
const head = await grown.grow(8)
it.prop(
  "same path, same ceiling, same cut, whatever the model is; a higher ceiling keeps no less",
  {
    ceiling: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_000 }))),
    raise: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_000 })),
    output: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))),
    reasoningBack: Schema.Boolean,
  },
  ({ ceiling, raise, output, reasoningBack }) => {
    const t = grown
    t.setCeiling(ceiling)
    t.wear({
      reasoningBack,
      ...(output !== null && { maxOutputTokens: output }),
    })
    const worn = t.preview(head, "Wait.").story.window
    t.wear({})
    assert.deepEqual(worn, t.standing())
    assert.deepEqual(t.preview(head, "Wait.").story.window, worn)
    if (ceiling === null) return assert.equal(worn.cut.outside, 0)
    t.setCeiling(ceiling + raise)
    const raised = t.standing()
    assert.ok(raised.cut.tokens >= worn.cut.tokens && raised.cut.outside <= worn.cut.outside)
  },
)

test("a truncation's continuation stands on the same window, the prose written going last", async () => {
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
  t.setCeiling(Math.floor(t.standing().cut.tokens / 2))
  cutNext = true
  const { narrated, head: landed, exit } = await t.send(parent, "Turn 9.")
  assert.ok(Exit.isSuccess(exit))
  const [first, second] = narrated
  assert.equal(narrated.length, 2)
  assert.deepEqual(second.msgs.at(-1), { role: "assistant", content: written })
  assert.equal(second.trace?.at(-1)?.subzone, "continuation")
  assert.deepEqual(second.window, first.window)
  assert.deepEqual(historyOf(second.msgs, second.trace), historyOf(first.msgs, first.trace!))
  assert.ok(t.S.log.nodes.get(landed)!.reply.some((p) => p.type === "text" && p.text.startsWith(written)))
})

test("a passage's opening carries no history, and says so", async () => {
  const clock = (value: number) => ({ op: "replace" as const, path: "/clock", value })
  const { heading: _heading, ...bare } = chat
  const card: Card = {
    ...bare,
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
    budget: () => windowBudget({ install: { ceiling: 10 } }),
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
  assert.deepEqual(historyOf(opening.msgs, opening.trace!), [])
  assert.deepEqual(opening.window?.cut, { tokens: 0, outside: 0 })
})

test("a narrate call carries its window however it ends: failed, blocked, or stopped before it was sent", async () => {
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
    fail = true
    const shown = t.preview(parent, "Turn 3.")
    const { narrated, exit } = await t.send(parent, "Turn 3.")
    assert.ok(Exit.isFailure(exit), label)
    const [c] = narrated
    assert.ok(c.fault, label)
    assert.deepEqual(c.window, shown.story.window, label)
  }
  const t = story({ narrate: scene })
  const parent = await t.grow(2)
  const shown = t.preview(parent, "Turn 3.")
  const { narrated } = await t.send(parent, "Turn 3.", makeSignal())
  const stopped = narrated.at(-1)!
  assert.deepEqual(stopped.window, shown.story.window, "stopped before its request was sent, it still says its window")
})
