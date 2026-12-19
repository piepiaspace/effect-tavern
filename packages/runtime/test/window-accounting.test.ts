// The recent transcript's two readings (#350): before lookup, over what stands at the path whatever the turn finds
// (window-cost.ts); before narrate, over what the assembled request carries beside its history (composition.ts), which
// only ever tightens the window. A preview reads the same as the turn sent, and says what it carries part by part.
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, type Message } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { windowBudget } from "../src/budget.ts"
import { inputComposition, nonHistoryTokens } from "../src/composition.ts"
import { StoryId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Event, type Events } from "../src/session.ts"
import { tokens } from "../src/tokens.ts"
import type { Hat } from "../src/fragment.ts"
import type { MessageTrace } from "../src/trace.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const go = (events: Events) => Effect.runPromise(outcome(events))
const historyOf = (msgs: readonly unknown[], traces: readonly MessageTrace[]) =>
  traces.filter((t) => t.zone === "history").map((t) => msgs[t.index])

test("what a request carries beside its history only tightens its window: a long line cuts more, live and in a preview", async () => {
  const declared: { contextTokens?: number } = {}
  const budget = (nonHistory: number) => windowBudget(declared, {}, nonHistory)
  const model = fake((o) => {
    const d = readStage(o)
    return d.phase === "narrate" ? { text: "The mist thickens around the stone pier. ".repeat(4) } : defaultAnswer(d)
  })
  const S = makeSession({ card: chat, rows: () => ({}), model: () => model, budget })
  laid(S, { text: "The pier." })
  let parent = (await go(S.perform({ kind: "advance", input: { text: "Turn 1." } }))).id
  for (const i of [2, 3, 4, 5])
    parent = (await go(S.perform({ kind: "advance", parent, input: { text: `Turn ${i}.` } }))).id
  const preview = (text: string) => {
    const p = previewNarrate({
      card: chat,
      rows: {},
      connection: { prefill: true, reasoningBack: false },
      budget,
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
  // a model that declares no context binds nothing: both readings keep the whole epoch
  const open = preview("雾".repeat(400))
  assert.deepEqual([open.story.window.budget.binds, open.story.window.cut.cutAfter], ["none", undefined])

  // a context that holds the short request whole, and a little more
  const short = preview("Turn 6.")
  const context = nonHistoryTokens(short.input) + short.story.window.cut.tokens + 50
  declared.contextTokens = context
  const roomy = preview("Turn 6.")
  assert.deepEqual([roomy.story.window.budget.binds, roomy.story.window.cut.cutAfter], ["model", undefined])

  // the turn's own line is no part of what stands at the path: only the request's own reading sees it; this one takes
  // half the history's room past the margin
  const line = "雾".repeat(Math.ceil((short.story.window.cut.tokens / 2 + 50) / 1.25))
  const long = preview(line)
  const { budget: b, cut } = long.story.window
  assert.ok(cut.cutAfter !== undefined && cut.tokens > 0, "the long line pushes the earliest turns out, not all")
  assert.ok(cut.tokens <= b.ceiling!)
  assert.equal(b.nonHistory, nonHistoryTokens(long.input), "the window was read over the request it shows")
  assert.equal(b.modelRoom, context - b.nonHistory)
  assert.ok(long.input.turn >= tokens(line))
  assert.ok(long.story.foldStart > 0)
  const outside = long.omitted.find((o) => o.reason === "outside_window")
  assert.ok(outside && outside.detail?.includes(`${long.story.foldStart} turns`))

  // the turn sent with that line reads the history the preview showed
  const calls: Extract<Event, { kind: "call" }>[] = []
  await Effect.runPromise(
    Stream.runForEach(S.perform({ kind: "advance", parent, input: { text: line } }), (e) =>
      Effect.sync(() => {
        if (e.kind === "call" && e.phase === "narrate") calls.push(e)
      }),
    ),
  )
  assert.deepEqual(historyOf(calls[0].msgs, calls[0].trace!), historyOf(long.messages, long.traces))
  // and what it carried reads the same, part by part, beside the usage a real call reports
  assert.deepEqual(inputComposition({ messages: calls[0].msgs, traces: calls[0].trace! }), long.input)
})

test("a request's composition counts each message by its zone, the delivery tool's wording apart from a wrap's context", () => {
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
  assert.equal(nonHistoryTokens(c), c.head + c.turn + c.tail + c.tool)
})

test("the window's first reading counts the hat narrate wears, named by id without asking for its model", async () => {
  const text = "雾".repeat(4000)
  const worn = { name: "long", narrate: { head: [{ role: "system", text }] } } as unknown as Hat
  const firstReading = async (wornId: string | undefined) => {
    const seen: number[] = []
    const model = fake((o) => {
      const d = readStage(o)
      return d.phase === "narrate" ? { text: "The pier." } : defaultAnswer(d)
    })
    const S = makeSession({
      card: chat,
      rows: () => ({}),
      model: () => model,
      hat: (id) => (id === "long" ? worn : undefined),
      ...(wornId !== undefined && { narrateHat: () => wornId }),
      budget: (nonHistory) => (seen.push(nonHistory), windowBudget({}, {}, nonHistory)),
    })
    laid(S, { text: "The pier." })
    await go(S.perform({ kind: "advance", input: { text: "Turn 1." } }))
    // a view names the hat off its own routing read
    const view = (id: string | undefined) =>
      S.standing({}, undefined, (n) => windowBudget({}, {}, n), id).window.budget.nonHistory
    return { first: seen[0], view: [view(undefined), view("long")] as const }
  }
  const [bare, hatted] = await Promise.all([firstReading(undefined), firstReading("long")])
  assert.ok(hatted.first >= bare.first + tokens(text), `${hatted.first} beside ${bare.first}`)
  assert.ok(hatted.view[1] >= hatted.view[0] + tokens(text))
  assert.deepEqual(bare.view, hatted.view)
})
