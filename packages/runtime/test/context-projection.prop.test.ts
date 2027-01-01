// What a request knows of the turns that left its window, over random trees: a story's (epoch.ts, retired-window.ts,
// context-engine/chronicle.ts, stage-view.ts) and a free chat's (chat-observe.ts, chat-observations.ts). Trees hold
// forks, chapters, resets, steps with no prose and turns past any ceiling; what is kept on them is what the harness
// itself keeps of a model's random answers, so nothing here is a state it could not reach.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeReply } from "@effect-tavern/provider"
import { Arbitrary, Effect, Schema, Stream } from "effect"
import { type Made, placeIn, share, upTo } from "../../provider/test/arbitraries.ts"
import { assemble, prepareCard } from "../src/assembly.ts"
import { windowBudget } from "../src/budget.ts"
import { dreamSlice } from "../src/capabilities/dream.ts"
import type { Boundary } from "../src/card.ts"
import { observationSlice, type ObservationSlice } from "../src/chat-observe.ts"
import { chatRequest } from "../src/chat-request.ts"
import { makeChatSession } from "../src/chat-session.ts"
import { createChatStore } from "../src/chat-store.ts"
import type { ChatTurn } from "../src/chat.ts"
import {
  CHRONICLE_WRAPPER_TOKENS,
  chronicleAt,
  type ChronicleEntry,
  chronicleEntryTokens,
} from "../src/context-engine/chronicle.ts"
import { freshTurns, planDream } from "../src/context-engine/dream.ts"
import { createMemoryContextPort } from "../src/context-engine/memory-port.ts"
import { recalledTurns, retiredTurns } from "../src/context-engine/recalled-history.ts"
import { stageView } from "../src/context-engine/stage-view.ts"
import { makeDerived } from "../src/derived.ts"
import { memoryEpoch } from "../src/epoch.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { compileState } from "../src/state.ts"
import { chat } from "./cards/index.ts"

// ───────── Random stories ─────────
/** One model answer to a dream: entries citing the turns it was shown, in whatever order the model wrote them. */
const answer = Arbitrary.all({
  entries: Arbitrary.array(Arbitrary.all({ at: share, span: upTo(3), size: upTo(80) }), { maxLength: 4 }),
  notes: Arbitrary.array(Arbitrary.all({ at: share, key: upTo(2) }), { maxLength: 2 }),
})
type Answer = Made<typeof answer>
const spec = Arbitrary.all({
  kind: Arbitrary.schema(Schema.Literals(["exchange", "exchange", "passage", "step", "told", "after"])),
  /** Of ten, one is past any small ceiling. */
  weight: Arbitrary.all({ huge: upTo(9), size: upTo(60) }),
  note: Arbitrary.schema(Schema.Boolean),
  tide: upTo(9),
  /** Of ten, three fork: from the turn this many before the newest. */
  fork: Arbitrary.all({ on: upTo(9), back: upTo(4) }),
  opens: upTo(9),
  dream: Arbitrary.schema(Schema.Boolean),
  answer,
})
type Spec = Made<typeof spec>
const specs = (least: number, most: number) => Arbitrary.array(spec, { minLength: least, maxLength: most })

const textOf = (word: string, id: number, { huge, size }: Spec["weight"]) =>
  `${word} ${id} ${"dock ".repeat(huge === 0 ? 900 : size)}`
const set = (value: number) => ({
  patches: [{ op: "replace" as const, path: "/tide", value }],
  events: [] as string[],
})
const nodeOf = (id: NodeId, parent: NodeId | null, s: Spec, word: string, boundary?: Boundary): Turn => {
  const silent = s.kind === "step" || s.kind === "told"
  const text = textOf(word, id, s.weight)
  return {
    id,
    parent,
    input:
      silent || s.kind === "passage"
        ? { text: "" }
        : { text: `${word} asks`, ...(s.note && { note: `${word} aside` }) },
    pre: { ...set(s.tide), ...(s.kind === "told" && { narrative: [text] }) },
    record: set(s.tide + 1),
    ...(s.kind === "after" && {
      amendments: [{ kind: "act", seed: 2, type: "x", patches: [], events: ["e"], narrative: [`${word} after`] }],
    }),
    deliveries: [],
    read: [],
    proseStatus: silent ? "omitted" : "generated",
    reply: silent ? [] : [{ type: "text", text }],
    theaters: {},
    ...(boundary && { boundary }),
  }
}

const core = makeDerived(
  () => assemble(prepareCard(chat, 0), {}),
  () => windowBudget(),
)
const cite = (fresh: readonly Turn[], at: number, span: number) => {
  const from = Math.min(placeIn(fresh.length, at), fresh.length - 1)
  return fresh.slice(from, from + span + 1).map((t) => Number(t.id))
}
/** The dream due on the branch at `at`, kept on its last turn as `dreamer.ts` keeps it. */
const dreamt = (log: Log.Log<Turn>, at: NodeId, { entries, notes }: Answer, word: string): Log.Log<Turn> => {
  const slice = dreamSlice(Log.chain(log, at))
  if (!slice) return log
  const before = core.at(slice.path).notes()
  const plan = planDream(
    slice.path,
    { before, now: before, read: new Set(before.keys()), fresh: slice.fresh },
    {
      chronicle: entries.map((e) => ({
        text: `${word} entry ${"x".repeat(e.size)}`,
        turnRefs: cite(slice.fresh, e.at, e.span),
      })),
      notes: notes.map((n) => ({
        key: `${n.key}`,
        summary: `${word} note`,
        body: `${word} body`,
        turnRefs: cite(slice.fresh, n.at, 0),
      })),
    },
  )
  return Log.amend(log, slice.anchor, {
    dreamt: true,
    ...(plan.ops.length && { noteOps: plan.ops }),
    ...(plan.chronicle.length && { chronicle: plan.chronicle }),
  })[0]
}
/** `log` grown by `list`: a fork never leaves the turns this call added. The last turn is the head. */
const grown = (
  log: Log.Log<Turn>,
  list: readonly Spec[],
  word: string,
  boundaryOf: (s: Spec, i: number) => Boundary | undefined,
) => {
  const own: NodeId[] = []
  for (const [i, s] of list.entries()) {
    const parent =
      own.length && s.fork.on < 3 ? own[Math.max(0, own.length - 1 - s.fork.back)] : (own.at(-1) ?? log.head)
    const id = log.next
    own.push(id)
    ;[log] = Log.add(log, nodeOf(id, parent, s, word, boundaryOf(s, i)))
    if (s.dream) log = dreamt(log, id, s.answer, word)
  }
  return log
}
const anyBoundary = ({ opens }: Spec): Boundary | undefined =>
  opens === 0 ? "reset" : opens < 3 ? "chapter" : undefined
const empty = Log.of<Turn>()
/** Any story: forks, chapters and resets anywhere. */
const stories = specs(1, 24).pipe(Arbitrary.map((list) => grown(empty, list, "tale", anyBoundary)))
/** Ceilings around the small turns' weight, and past every one of them. */
const ceilings = Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })))
const at = (ceiling: number) =>
  makeDerived(
    () => assemble(prepareCard(chat, 0), {}),
    () => windowBudget({ install: { ceiling } }),
  )

// ───────── P1: a reset is a wall ─────────
const tide = compileState({
  schema: { type: "object", properties: { tide: { type: "integer" } }, required: ["tide"] },
  initial: { tide: 0 },
})
const attempt = (read: () => unknown) => {
  try {
    return read()
  } catch (cause) {
    return String(cause)
  }
}
/** All a model may read of the past at `head`, or on the turn that opens on `opens` after it, asked every way it can. */
const readable = (log: Log.Log<Turn>, head: NodeId, ceiling: number, opens?: Boundary) => {
  const path = Log.chain(log, head)
  const here = at(ceiling).at(path)
  const window = here.window()
  const remembered = memoryEpoch(path, opens)
  const activeWindowIds = new Set(opens ? [] : path.slice(window.absolute).map((t) => t.id))
  const retired = retiredTurns({ path, boundary: opens, activeWindowIds })
  const view = stageView({
    anchorPath: path,
    transcript: remembered,
    evidence: createMemoryContextPort(() => log, new Map()),
    activeWindowIds,
    compiled: tide,
    state: tide.validate({
      tide: remembered.length ? (path.at(-1)!.record!.patches[0] as { value: number }).value : 0,
    }),
  })
  const history = view.history!
  const pages = (options: { limit: number; maxBytes?: number }) => {
    const out: unknown[] = []
    for (let cursor: string | undefined, n = 0; n < 40; n++) {
      const page = history.search("dock", { ...options, ...(cursor !== undefined && { cursor }) })
      out.push(page)
      if ((cursor = page.nextCursor) === undefined) break
    }
    return out
  }
  return {
    window: opens ? undefined : window.view,
    chronicle: here.chronicle(opens),
    notes: [...here.notes(opens)],
    recalled: recalledTurns(path, [...retired]),
    fresh: opens ? [] : freshTurns(path).map((t) => t.id),
    dream: opens ? undefined : dreamSlice(path)?.anchor,
    info: history.windowInfo(),
    recent: history.recent(10),
    search: [pages({ limit: 2 }), pages({ limit: 20, maxBytes: 600 })],
    around: remembered.map((t) => [
      attempt(() => history.window(t.id)),
      attempt(() => history.window(t.id, { before: 3, after: 1, maxBytes: 700 })),
    ]),
    diff: opens
      ? undefined
      : [undefined, null, ...remembered.map((t) => t.id)].map((since) => attempt(() => view.state!.diff(since))),
  }
}

it.prop(
  "P1: whatever the life before a reset held, nothing a model may read after it changes by a byte",
  { old: specs(1, 10), other: specs(10, 10), fresh: specs(1, 10), ceiling: ceilings },
  ({ old, other, fresh, ceiling }) => {
    // The other old life has as many turns, each the player's or not as it was: a turn's number, like its id, is its
    // place in the story's timeline and no memory of it. Its words, weights, state, forks, dreams and notes are its own.
    const played = (s: Spec) => s.kind === "exchange" || s.kind === "after"
    const rewritten = old.map((s, i): Spec => {
      const o = other[i]
      return {
        ...o,
        kind: played(s) ? (o.weight.size % 2 ? "exchange" : "after") : played(o) ? "told" : o.kind,
        fork: s.fork,
      }
    })
    const lives = [grown(empty, old, "first", anyBoundary), grown(empty, rewritten, "second", anyBoundary)].map(
      (past) => ({
        past,
        log: grown(past, fresh, "now", (s, i) => (i === 0 ? "reset" : s.opens < 3 ? "chapter" : undefined)),
      }),
    )
    const [a, b] = lives
    const from = a.past.next
    for (const id of a.log.nodes.keys())
      if (id >= from) {
        assert.deepEqual(readable(a.log, id, ceiling), readable(b.log, id, ceiling), `#${id}`)
        assert.doesNotMatch(JSON.stringify(readable(a.log, id, ceiling)), /first/)
      }
    // the turn that opens on the reset is written before it is on the path
    const opening = lives.map(({ past }) => readable(past, past.head!, ceiling, "reset"))
    assert.deepEqual(opening[0], opening[1])
    assert.doesNotMatch(JSON.stringify(opening[0]), /first/)
  },
  { arbitrary: { runs: 300 } },
)

// ───────── P2 & P3: what is told of the turns that left ─────────
/** Every distinct entry in the order its events finished, then began. A fork can leave overlapping dreams. */
const kept = (path: readonly Turn[]) =>
  [
    ...new Map(path.flatMap((t) => t.chronicle ?? []).map((e) => [JSON.stringify([e.turnRefs, e.text]), e])).values(),
  ].sort(
    (a, b) => Math.max(...a.turnRefs) - Math.max(...b.turnRefs) || Math.min(...a.turnRefs) - Math.min(...b.turnRefs),
  )
/** What `entries` cost a request, the tag they stand in counted. */
const weightOf = (entries: readonly ChronicleEntry[]) =>
  entries.length && CHRONICLE_WRAPPER_TOKENS + entries.reduce((n, e) => n + chronicleEntryTokens(e), 0)

it.prop(
  "P2: a chapter's opening tells what is kept of the chapters before it, though nothing is cut from its own window",
  { before: specs(2, 12), opening: spec, budget: upTo(500) },
  ({ before, opening, budget }) => {
    const past = grown(empty, before, "tale", anyBoundary)
    const log = grown(past, [{ ...opening, weight: { huge: 1, size: 1 }, dream: false }], "now", () => "chapter")
    const path = Log.path(log)
    const window = at(600).at(path).window()
    assert.equal(window.view.cut.cutAfter, undefined)
    const entries = kept(memoryEpoch(path))
    const told = chronicleAt(path, window.absolute, () => true, undefined, budget).entries
    const last = entries.at(-1)
    if (last && weightOf([last]) <= budget) assert.deepEqual(told.at(-1), last)
    if (weightOf(entries) <= budget) assert.deepEqual(told, entries)
    // as the narrator and the inspector ask for it, and all of these fit
    assert.deepEqual(at(600).at(path).chronicle().entries, entries)
    // and it reads the same on the turn that opens the chapter, before that turn is on the path
    const ahead = chronicleAt(Log.path(past), 0, () => true, "chapter", budget)
    assert.deepEqual(ahead.entries, told)
    assert.deepEqual(at(600).at(Log.path(past)).chronicle("chapter").entries, entries)
  },
  { arbitrary: { runs: 300 } },
)

it.prop(
  "P3: the chronicle tells of no turn still read word for word, none off the branch, in the order it happened, in budget",
  { log: stories, ceiling: ceilings, budget: upTo(500) },
  ({ log, ceiling, budget }) => {
    for (const id of log.nodes.keys()) {
      const path = Log.chain(log, id)
      const { absolute, entries: window } = at(ceiling).at(path).window()
      const {
        entries: told,
        tokens: weight,
        omittedByBudget,
      } = chronicleAt(path, absolute, () => true, undefined, budget)
      const read = new Set(window.flatMap((e) => (e.kind === "exchange" ? [e.nodeId] : [e.fromNode, e.toNode])))
      const memory = memoryEpoch(path)
      const remembered = new Set(memory.map((t) => t.id))
      for (const entry of told) {
        assert.ok(entry.turnRefs.length > 0)
        for (const ref of entry.turnRefs) assert.ok(remembered.has(ref) && !read.has(ref), `#${ref} at #${id}`)
      }
      const retired = new Set(path.slice(0, absolute).map((t) => t.id))
      const eligible = kept(memory).filter((e) => e.turnRefs.every((ref) => retired.has(ref)))
      assert.deepEqual(told, eligible.slice(omittedByBudget), `at #${id}`)
      if (omittedByBudget) assert.ok(weightOf(eligible.slice(omittedByBudget - 1)) > budget)
      assert.equal(weight, weightOf(told))
      assert.ok(weight <= budget)
    }
  },
  { arbitrary: { runs: 300 } },
)

// ───────── P4: the window's own steps ─────────
const plain: Spec = {
  kind: "exchange",
  weight: { huge: 1, size: 0 },
  note: false,
  tide: 0,
  fork: { on: 9, back: 0 },
  opens: 9,
  dream: false,
  answer: { entries: [], notes: [] },
}

it.prop(
  "P4: under any ceiling the cut rests between moves, and never on how long what is kept of the past has grown",
  {
    ceiling: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60_000 }))),
    sizes: Arbitrary.array(share, { minLength: 60, maxLength: 60 }),
    longer: upTo(4_000),
  },
  ({ ceiling, sizes, longer }) => {
    const budget = windowBudget({ install: { ceiling } })
    assert.ok(budget.stride >= 1 && budget.stride <= Math.max(1, Math.floor(ceiling / 2)))
    if (ceiling < 400) return
    // turns of a twentieth to a tenth of the ceiling: some thirty to sixty fill it over and over
    const path = sizes.map((s, i): Turn => ({
      ...nodeOf(NodeId.make(i), i ? NodeId.make(i - 1) : null, plain, "t"),
      reply: [{ type: "text", text: "p".repeat(Math.floor((ceiling / 20) * (1 + placeIn(100, s) / 100)) * 4 - 40) }],
    }))
    const derived = makeDerived(
      () => assemble(prepareCard(chat, 0), {}),
      () => budget,
    )
    const cuts = path.map((_, n) => derived.at(path.slice(0, n + 1)).window().absolute)
    const over = cuts.filter((c) => c > 0).length
    const moves = cuts.filter((c, n) => n > 0 && c !== cuts[n - 1]).length
    assert.ok(over > 10 && moves * 2 <= over + 2, `${moves} moves in ${over} turns past a ceiling of ${ceiling}`)
    const heavy = path.map((t, i) =>
      i % 5 === 4 ? { ...t, chronicle: [{ text: "k".repeat(longer), turnRefs: [t.id] }], dreamt: true as const } : t,
    )
    assert.deepEqual(
      heavy.map((_, n) => derived.at(heavy.slice(0, n + 1)).window().absolute),
      cuts,
    )
  },
)

// ───────── The same of a free chat, played through its session ─────────
const chatTurns = Arbitrary.array(
  Arbitrary.all({
    /** The reply's weight in tokens; of ten, one is past any of the ceilings. */
    size: upTo(1_200),
    huge: upTo(9),
    /** Of ten, three fork: from the turn this many before the newest. */
    fork: Arbitrary.all({ on: upTo(9), back: upTo(4) }),
    /** How many turns are said while a stretch read here waits for its answer; past three, none is read. */
    lag: upTo(5),
    record: upTo(1_000),
  }),
  { minLength: 2, maxLength: 14 },
)
const pair = { provider: ProviderId.make("p"), model: ModelId.make("m") }

it.effect.prop(
  "P3, P4 of a chat: a record tells only of its own branch's turns, once all are out, moves no cut, and parts the reasoning signed before it",
  { turns: chatTurns, ceiling: upTo(4_000) },
  ({ turns, ceiling: raw }) =>
    Effect.gen(function* () {
      const ceiling = raw + 1
      const prompts: { readonly told: string; readonly thoughts: readonly number[] }[] = []
      const model = {
        ...fake((o): FakeReply => {
          const texts = o.prompt.map(fakeText)
          const thoughts = o.prompt.flatMap((m) =>
            m.role === "assistant" ? m.content.flatMap((c) => (c.type === "reasoning" ? [Number(c.text)] : [])) : [],
          )
          const n = prompts.push({ told: texts.find((t) => t.startsWith("<observations>")) ?? "", thoughts }) - 1
          const { size, huge } = turns[n]
          return { text: "w".repeat((huge === 0 ? 6_000 : size) * 4 + 4), reasoning: `${n}` }
        }),
        reasoningBack: true,
      }
      const S = makeChatSession({
        store: createChatStore({
          log: { nodes: [], head: null },
          bodies: {},
          settings: { mode: "playground", window: { ceiling } },
        }),
        models: { resolve: () => ({ pair, model }) },
      })
      let reading: { readonly slice: ObservationSlice; readonly due: number; readonly text: string } | undefined
      yield* Effect.forEach(
        turns,
        (t, i) =>
          Effect.gen(function* () {
            const parent = i === 0 ? null : NodeId.make(t.fork.on < 3 ? Math.max(0, i - 1 - t.fork.back) : i - 1)
            yield* Stream.runDrain(S.perform({ kind: "send", parent, input: { text: `ask ${i}` } }))
            // one reader at a time, whose answer lands on the branch it read however far the talk has gone, or elsewhere
            const slice = reading || t.lag > 3 ? undefined : observationSlice(S.log, NodeId.make(i), ceiling)
            if (slice) {
              const known = slice.path.map((p) => p.id).join(" ")
              reading = { slice, due: i + t.lag, text: `[${known}] ${"k".repeat(t.record * 4)}` }
            }
            if (reading && reading.due <= i) {
              assert.ok(S.observe(reading.slice, reading.text))
              reading = undefined
            }
          }),
        { discard: true },
      )
      assert.equal(prompts.length, turns.length)
      const request = (path: readonly ChatTurn[]) => {
        const { run } = path.at(-1)!
        return chatRequest({
          path,
          ceiling,
          run: run!,
          input: { text: "." },
          format: model.format,
          reasoningBack: true,
        })
      }
      for (const id of S.log.nodes.keys()) {
        const path = Log.chain(S.log, id)
        const [told, untold] = [path, path.map(({ observation: _observation, ...t }) => t)].map(request)
        assert.deepEqual(told.window, untold.window)
        const out = new Set(path.slice(0, told.window.cut.outside).map((t) => Number(t.id)))
        const record = told.messages
          .flatMap((m) => (typeof m.content === "string" ? [m.content] : []))
          .find((text) => text.startsWith("<observations>"))
        for (const [, known] of (record ?? "").matchAll(/^\[([\d ]+)\]/gm))
          for (const n of known.split(" ")) assert.ok(out.has(Number(n)), `#${n} is told of after #${id}`)
        assert.equal(told.thinkingPrefix === untold.thinkingPrefix, record === undefined)
        for (const n of prompts[id].thoughts) assert.equal(prompts[n].told, prompts[id].told, `#${n} at #${id}`)
      }
    }),
)
