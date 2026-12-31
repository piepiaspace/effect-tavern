// The path's three projections (projection.ts): the model transcript, its window, and the reader stream.
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, fakeText } from "@effect-tavern/provider"
import { Arbitrary, Effect, Schema, Stream } from "effect"
import { test } from "vite-plus/test"
import { upTo } from "../../provider/test/arbitraries.ts"
import type { Card } from "../src/card.ts"
import { NodeId, StoryId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Event, type Events, type Store, type Turn } from "../src/session.ts"
import type { MessageTrace } from "../src/trace.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"
import {
  CHAT_WINDOW_STRIDE_TOKENS,
  STORY_WINDOW_STRIDE_TOKENS,
  windowBudget,
  type WindowBudget,
  type WindowBudgetPolicy,
} from "../src/budget.ts"
import {
  narratorMessages,
  projectModelTranscript,
  projectReaderStream,
  resolveDeterministicWindow,
  type TranscriptEntry,
} from "../src/projection.ts"

const turn = (id: number, extra: Partial<Turn> = {}): Turn => ({
  id: NodeId.make(id),
  parent: id === 0 ? null : NodeId.make(id - 1),
  input: { text: "continue" },
  theaters: {},
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: `reply ${id}` }],
  ...extra,
})
/** A step that wrote no prose: its line unresolved, its event and coordinate in its pre, what it told if anything. */
const step = (id: number, told?: string): Turn =>
  turn(id, {
    input: { text: "north" },
    proseStatus: "omitted",
    reply: [],
    pre: {
      patches: [{ op: "replace", path: "/x", value: id }],
      events: [`stepped_${id}`],
      ...(told && { narrative: [told] }),
      act: { type: "step", seed: 1 },
    },
  })
const line = (n: number, extra: (id: number) => Partial<Turn> = () => ({})) =>
  Array.from({ length: n }, (_, id) => turn(id, extra(id)))
const cut = (path: readonly Turn[], p: WindowBudgetPolicy) =>
  resolveDeterministicWindow(projectModelTranscript(path), p)
const exchange = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : undefined)
const firstNode = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : e.fromNode)
const lastNode = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : e.toNode)
const sum = (es: readonly TranscriptEntry[]) => es.reduce((s, e) => s + e.tokens, 0)
/** Where a cut may fall, as the blueprint has it: the next exchange carries its line, and no node is split. */
const legal = (entries: readonly TranscriptEntry[], i: number) => {
  if (i === entries.length) return true
  if (i === 0 || firstNode(entries[i]) === lastNode(entries[i - 1])) return false
  const next = entries.slice(i).find((e) => e.kind === "exchange")
  return next === undefined || (next.kind === "exchange" && next.user !== undefined)
}

test("FR-6: twenty steps with no prose fold into one interlude of what their creator told, and push out no exchange", () => {
  const talk = line(5) // a greeting's prose, then four exchanges
  const steps = Array.from({ length: 20 }, (_, i) =>
    step(5 + i, i === 7 ? "A trap springs; the party climbs out bruised." : i === 19 ? "The dragon falls." : undefined),
  )
  const path = [...talk, ...steps]
  const entries = projectModelTranscript(path)
  const interludes = entries.filter((e) => e.kind === "interlude")
  assert.deepEqual(interludes, [
    {
      kind: "interlude",
      fromNode: steps[0].id,
      toNode: steps[19].id,
      lines: ["A trap springs; the party climbs out bruised.", "The dragon falls."],
      tokens: interludes[0].tokens,
    },
  ])
  // a ceiling that holds all but the greeting keeps the four exchanges and the interlude after them, which counts
  const total = entries.reduce((s, e) => s + e.tokens, 0)
  const w = resolveDeterministicWindow(entries, { ceiling: total - entries[0].tokens, stride: total })
  assert.deepEqual(
    w.entries.flatMap((e) => exchange(e) ?? []),
    [1, 2, 3, 4],
  )
  assert.equal(w.entries.at(-1)?.kind, "interlude")
  assert.equal(w.tokens, total - entries[0].tokens)
  const text = narratorMessages(w.entries)
    .map((m) => m.text)
    .join("\n")
  assert.doesNotMatch(text, /stepped_|north|"x"|\/x/)
  // the timeline keeps every node, and the reader lists each step as one compact line
  const items = projectReaderStream(
    path.map((t) => ({
      prose: t.reply.length ? `reply ${t.id}` : "",
      proseStatus: t.proseStatus,
      told: t.pre?.narrative,
      events: t.pre?.events,
    })),
  )
  assert.equal(items.filter((i) => i.kind === "step").length, 20)
  assert.deepEqual(items[12], {
    kind: "step",
    node: items[12].node,
    told: ["A trap springs; the party climbs out bruised."],
    events: [],
  })
  assert.deepEqual(items[5], { kind: "step", node: items[5].node, told: [], events: ["stepped_5"] })
})

test("an exchange's own told lines stand between its line and its prose; a purely internal step is nothing", () => {
  const struck = turn(1, { pre: { patches: [], events: ["slain"], narrative: ["The dragon is dead."] } })
  const quiet = step(2)
  const entries = projectModelTranscript([turn(0), struck, quiet])
  assert.equal(entries.length, 2)
  const roles = narratorMessages(
    resolveDeterministicWindow(entries, { ceiling: null, stride: STORY_WINDOW_STRIDE_TOKENS }).entries,
  )
    .slice(2)
    .map((m) => [m.role, m.text])
  assert.deepEqual(roles, [
    ["user", "continue"],
    ["system", "The dragon is dead."],
    ["assistant", "reply 1"],
  ])
})

test("under the ceiling nothing is cut and a greeting stays; no ceiling at all keeps the whole epoch", () => {
  const path = line(6, (id) => (id === 0 ? { input: { text: "" } } : {}))
  const entries = projectModelTranscript(path)
  const total = sum(entries)
  for (const ceiling of [total, total + 1, null]) {
    const w = resolveDeterministicWindow(entries, { ceiling, stride: 1 })
    assert.deepEqual([w.entries, w.cutAfter, w.tokens], [entries, undefined, total])
  }
  assert.equal(narratorMessages(entries)[0]?.text, "reply 0", "the greeting opens the history")
})

test("a small budget takes the exact cut; a mark is taken only when what it keeps is at least half the ceiling", () => {
  const path = line(12)
  const entries = projectModelTranscript(path)
  const each = entries[1].tokens
  const total = sum(entries)
  // marks every three turns from the epoch's start: #3, #6, #9
  const p = (ceiling: number): WindowBudgetPolicy => ({ ceiling, stride: each * 3 })
  // room for 7 turns: the exact cut is after #4, the next mark #6 keeps 6 of them, over half: the window rests there
  assert.deepEqual([cut(path, p(each * 7)).cutAfter, cut(path, p(each * 7)).tokens], [5, each * 6])
  // room for 2 turns: the exact cut keeps #10 and #11; the next mark past it is none, so the exact cut it is
  assert.deepEqual([cut(path, p(each * 2)).cutAfter, cut(path, p(each * 2)).tokens], [9, each * 2])
  // room for 4: exact after #7, the mark #9 would keep 3 of 4 turns' room, half or more: it rests on #9
  assert.equal(cut(path, p(each * 4)).cutAfter, 8)
  // one mark, at #8: it keeps 4 turns, exactly half of a ceiling of 8 (taken), under half of one of 9 (the exact cut)
  assert.equal(cut(path, { ceiling: each * 8, stride: each * 8 }).tokens, each * 4)
  assert.equal(cut(path, { ceiling: each * 9, stride: each * 8 }).tokens, each * 9)
  assert.ok(cut(path, p(total - 1)).tokens <= total - 1)
})

test("a window never opens on prose whose line it cut, nor on the told lines of a node it cut", () => {
  const path = line(5, (id) => (id === 3 ? { input: { text: "" } } : {}))
  const entries = projectModelTranscript(path)
  const at = (from: number) => sum(entries.slice(from))
  assert.equal(cut(path, { ceiling: at(2), stride: 1 }).cutAfter, 1)
  const w = cut(path, { ceiling: at(3), stride: 1 })
  assert.deepEqual([w.cutAfter, w.entries.flatMap((e) => exchange(e) ?? [])], [3, [4]], "#3 is a passage's prose")
  // an act after the exchange tells its lines under the same node: the two go together or not at all
  const acted = line(4, (id) =>
    id === 2
      ? { amendments: [{ kind: "act", seed: 2, type: "x", patches: [], events: ["e"], narrative: ["after"] }] }
      : {},
  )
  const es = projectModelTranscript(acted)
  const after = es.findIndex((e) => e.kind === "interlude")
  assert.equal(firstNode(es[after]), lastNode(es[after - 1]))
  const tail = resolveDeterministicWindow(es, { ceiling: sum(es.slice(after)), stride: 1 })
  assert.ok(tail.entries[0] !== es[after], "the told lines after #2 never open a window that cut #2")
})

test("a ceiling too small for the latest exchange keeps no history at all", () => {
  const w = cut(line(3), { ceiling: 1, stride: STORY_WINDOW_STRIDE_TOKENS })
  assert.deepEqual([w.entries, w.tokens, w.cutAfter], [[], 0, 2])
})

test("a larger budget never keeps less: 60k and 64k over a long story at the stride of 8,192", () => {
  const path = line(200, (id) => ({ reply: [{ type: "text", text: "雾".repeat(400 + ((id * 37) % 300)) }] }))
  const entries = projectModelTranscript(path)
  const kept = (ceiling: number) =>
    resolveDeterministicWindow(entries, { ceiling, stride: CHAT_WINDOW_STRIDE_TOKENS }).tokens
  let last = 0
  for (let c = 56_000; c <= 68_000; c += 500) {
    assert.ok(kept(c) >= last, `${c} keeps ${kept(c)}, under the ${last} a smaller ceiling kept`)
    assert.ok(kept(c) <= c)
    last = kept(c)
  }
  assert.ok(kept(64_000) >= kept(60_000))
})

test("small story ceilings clamp stride to half-window so appended turns hold steady between jumps instead of cutting every turn", () => {
  const path = line(120, (id) => ({ reply: [{ type: "text", text: "雾".repeat(220 + (id % 5) * 10) }] }))
  const clamped = windowBudget({ install: { ceiling: 16_000 } })
  assert.equal(clamped.stride, 4_096)
  const countMoves = (policy: WindowBudgetPolicy) => {
    const cuts = Array.from({ length: path.length }, (_, k) => cut(path.slice(0, k + 1), policy).cutAfter ?? -1)
    return cuts.flatMap((c, k) => (k > 0 && c !== cuts[k - 1] ? [k] : []))
  }
  const clampedMoves = countMoves(clamped)
  const unclampedMoves = countMoves({ ceiling: 16_000, stride: STORY_WINDOW_STRIDE_TOKENS })
  // Without clamping, 32K stride exceeds ceiling=16K so every turn past overflow falls back to exact and breaks cache.
  assert.ok(unclampedMoves.length >= 60, `expected per-turn cuts without clamp, got ${unclampedMoves.length}`)
  // With half-window clamping, cuts jump in ~8K blocks and hold steady for dozens of turns between jumps.
  assert.ok(clampedMoves.length <= 8, `expected few block jumps with clamp, got ${clampedMoves.join(", ")}`)
})

test("past the ceiling the cut moves a mark at a time and holds between, the prefix unchanged", () => {
  const path = line(30)
  const each = projectModelTranscript(path)[1].tokens
  const p: WindowBudgetPolicy = { ceiling: each * 10, stride: each * 3 }
  const cuts = Array.from({ length: 30 }, (_, k) => cut(path.slice(0, k + 1), p).cutAfter ?? -1)
  const moves = cuts.flatMap((c, k) => (k > 0 && c !== cuts[k - 1] ? [k] : []))
  assert.ok(moves.length >= 5)
  for (let i = 1; i < moves.length; i++) assert.ok(moves[i] - moves[i - 1] >= 3, `moves at ${moves.join(", ")}`)
})

// ───────── Properties of the cut ─────────
const paths = Arbitrary.array(
  Arbitrary.all({
    kind: Arbitrary.schema(Schema.Literals(["exchange", "passage", "step", "told", "after"])),
    size: upTo(60),
  }),
  { maxLength: 40 },
).pipe(
  Arbitrary.map((nodes) =>
    nodes.map(({ kind, size }, id) => {
      const prose = [{ type: "text" as const, text: "p".repeat(size + 1) }]
      return kind === "step" || kind === "told"
        ? step(id, kind === "told" ? "t".repeat(size + 1) : undefined)
        : turn(id, {
            reply: prose,
            ...(kind === "passage" && { input: { text: "" } }),
            ...(kind === "after" && {
              amendments: [{ kind: "act", seed: 2, type: "x", patches: [], events: ["e"], narrative: ["after"] }],
            }),
          })
    }),
  ),
)
const budget = { path: paths, a: upTo(400), b: upTo(400), stride: upTo(120) }

it.prop("the cut is a pure function of the path and the budget", budget, ({ path, a, stride }) => {
  const p = { ceiling: a, stride }
  const w = resolveDeterministicWindow(projectModelTranscript(path), p)
  const copy = structuredClone(path) // fresh turns: nothing memoized carries over
  assert.deepEqual(resolveDeterministicWindow(projectModelTranscript(copy), p), w)
})

it.prop("a larger budget never keeps less, and no ceiling keeps everything", budget, ({ path, a, b, stride }) => {
  const entries = projectModelTranscript(path)
  const kept = (ceiling: number | null) => resolveDeterministicWindow(entries, { ceiling, stride }).entries.length
  assert.ok(kept(Math.max(a, b)) >= kept(Math.min(a, b)))
  assert.equal(kept(null), entries.length)
})

it.prop(
  "what a cut keeps fits the ceiling, is whole entries from a legal cut on, and is the most that fits or half the ceiling",
  budget,
  ({ path, a, stride }) => {
    const entries = projectModelTranscript(path)
    const w = resolveDeterministicWindow(entries, { ceiling: a, stride })
    const start = entries.length - w.entries.length
    w.entries.forEach((e, i) => assert.equal(e, entries[start + i]))
    assert.equal(w.tokens, sum(w.entries))
    if (start === 0) return assert.ok(sum(entries) <= a, "nothing is cut only under the ceiling")
    assert.ok(w.tokens <= a)
    assert.ok(legal(entries, start), "a cut opens on a player's line and splits no node")
    assert.equal(w.cutAfter, lastNode(entries[start - 1]))
    const exact = entries.findIndex((_, i) => i > 0 && legal(entries, i) && sum(entries.slice(i)) <= a)
    const most = exact < 0 ? entries.length : exact
    assert.ok(start === most || w.tokens >= Math.floor(a / 2), "a mark past the exact cut keeps half the ceiling")
    assert.ok(start >= most)
  },
)

// Lined paths: every exchange carries its line, so where the cut falls is the marks' business alone.
const appending = { path: paths, more: paths, stride: upTo(160) }
it.prop(
  "with room for four strides, appended turns move the cut only on, a stride or more at a time",
  appending,
  ({ path, more, stride }) => {
    const lined = (t: Turn): Turn => (t.input.text ? t : { ...t, input: { text: "go" } })
    const base = path.map(lined)
    const tail = more.map((t, i) => lined({ ...t, id: NodeId.make(base.length + i) }))
    const s = Math.max(1, stride)
    const all = projectModelTranscript([...base, ...tail])
    const widest = Math.max(0, ...all.map((e) => e.tokens))
    const p: WindowBudgetPolicy = { ceiling: 4 * (s + widest), stride: s }
    let prev = 0
    for (let k = 0; k <= tail.length; k++) {
      const entries = projectModelTranscript([...base, ...tail.slice(0, k)])
      const w = resolveDeterministicWindow(entries, p)
      const at = sum(entries) - w.tokens // the tokens cut away, from the epoch's start
      assert.ok(at >= prev, "the cut only moves on")
      if (at !== prev && prev > 0) assert.ok(at - prev >= s, "a move is at least a stride")
      prev = at
    }
  },
)

// ───────── Through a session: the transcript a turn reads, the timeline, a restart and a preview ─────────
const walk: Card = {
  ...chat,
  passages: [],
  state: {
    schema: {
      type: "object",
      properties: { x: { type: "integer" }, slain: { type: "boolean" } },
      required: ["x", "slain"],
    },
    initial: { x: 0, slain: false },
  },
  logic: `
    export function act(state, action) {
      if (action.type === "strike")
        return { state: { ...state, slain: true }, events: ["dragon_slain"], narrative: "The blade finds its heart: the dragon is dead." }
      const x = state.x + 1
      const told = x === 8 ? "A trap springs; the party climbs out bruised." : x === 20 ? "The dragon falls." : undefined
      return { state: { ...state, x }, events: ["stepped_" + x], ...(told && { narrative: told }) }
    }
  `,
}
const narrating = () => {
  const prompts: string[][] = []
  let n = 0
  const model = fake((o) => {
    const d = readStage(o)
    if (d.phase !== "narrate") return defaultAnswer(d)
    prompts.push(o.prompt.map(fakeText))
    return { text: `Reply ${++n}.` }
  })
  return { prompts, model: () => model }
}
const go = (events: Events) => Effect.runPromise(outcome(events))

test("FR-6: twenty steps keep twenty nodes, read as one interlude, and leave the four exchanges before them in view", async () => {
  const { prompts, model } = narrating()
  let policy: WindowBudget = windowBudget()
  const S = makeSession({
    card: walk,
    rows: () => plain,
    model,
    preparePure: bunPreparePure,
    budget: () => policy,
  })
  laid(S, { text: "The road begins." })
  for (const i of [1, 2, 3, 4]) await go(S.perform({ kind: "advance", input: { text: `Say ${i}.` } }))
  const steps: NodeId[] = []
  for (let i = 0; i < 20; i++)
    steps.push(
      (
        await go(
          S.perform({
            kind: "advance",
            input: { text: "north" },
            action: { type: "step" },
            stages: { narrate: false },
          }),
        )
      ).id,
    )
  const path = Log.chain(S.log, steps[19])
  const entries = projectModelTranscript(path)
  // room for all but the greeting: the four exchanges and the interlude after them
  policy = { ...policy, ceiling: sum(entries) - entries[0].tokens, stride: 1 }
  await go(S.perform({ kind: "advance", input: { text: "How do you fare?" } }))

  const nodes = S.timeline().nodes
  assert.equal(nodes.length, 26)
  assert.equal(nodes.filter((n) => n.proseStatus === "omitted").length, 20)
  const interludes = entries.filter((e) => e.kind === "interlude")
  assert.deepEqual(
    interludes.map((e) => e.kind === "interlude" && [e.fromNode, e.toNode, e.lines]),
    [[steps[0], steps[19], ["A trap springs; the party climbs out bruised.", "The dragon falls."]]],
  )
  const sent = prompts.at(-1)!
  assert.deepEqual(
    sent.filter((m) => m.includes("<world_interlude>")),
    ["<world_interlude>\nA trap springs; the party climbs out bruised.\nThe dragon falls.\n</world_interlude>"],
  )
  for (const i of [1, 2, 3, 4]) assert.ok(sent.includes(`Say ${i}.`) && sent.includes(`Reply ${i}.`))
  assert.ok(!sent.includes("The road begins."), "the greeting is what the ceiling cuts")
  const all = sent.join("\n")
  assert.doesNotMatch(all, /stepped_|north/)
  // the reader lists each step as one compact line: its creator's words, else its event
  const reader = projectReaderStream(nodes.filter((n) => steps.includes(n.id)))
  assert.deepEqual(
    [reader[0], reader[7]].map((i) => i.kind === "step" && [i.told, i.events]),
    [
      [[], ["stepped_1"]],
      [["A trap springs; the party climbs out bruised."], []],
    ],
  )
})

test("a turn's own verdict reaches its own narrator before the prose, and stands there in the history after", async () => {
  const { prompts, model } = narrating()
  const S = makeSession({ card: walk, rows: () => plain, model, preparePure: bunPreparePure })
  laid(S, { text: "The dragon wakes." })
  await go(S.perform({ kind: "advance", input: { text: "I strike." }, action: { type: "strike" } }))
  const told = "<world_interlude>\nThe blade finds its heart: the dragon is dead.\n</world_interlude>"
  const first = prompts.at(-1)!
  assert.equal(first[first.indexOf("<input>\nI strike.\n</input>") + 1], told)
  await go(S.perform({ kind: "advance", input: { text: "I look around." } }))
  const next = prompts.at(-1)!
  const at = next.indexOf("I strike.")
  assert.deepEqual(next.slice(at, at + 3), ["I strike.", told, "Reply 1."])
})

test("the same path and budget cut the same live, in a preview and after a restart; a grown budget restores it", async () => {
  let saved: Log.Snapshot<Turn> | undefined
  const store: Store = { read: () => saved, write: (_c, log) => void (saved = Log.snapshot(log)) }
  const whole: WindowBudget = { ...windowBudget(), stride: 1 }
  let policy = whole
  const model = fake((o) => {
    const d = readStage(o)
    return d.phase === "narrate" ? { text: "The mist thickens around the stone pier. ".repeat(3) } : defaultAnswer(d)
  })
  const open = () => makeSession({ card: chat, rows: () => ({}), model: () => model, store, budget: () => policy })
  const S = open()
  laid(S, { text: "The pier." })
  const one = await go(S.perform({ kind: "advance", input: { text: "Turn 1." } }))
  const each = projectModelTranscript(Log.chain(S.log, one.id))[1].tokens
  policy = { ...whole, ceiling: Math.floor(3.5 * each) }
  let parent = one.id
  for (const i of [2, 3, 4, 5, 6])
    parent = (await go(S.perform({ kind: "advance", parent, input: { text: `Turn ${i}.` } }))).id
  const live: Extract<Event, { kind: "call" }>[] = []
  await Effect.runPromise(
    Stream.runForEach(S.perform({ kind: "advance", parent, input: { text: "Turn 7." } }), (e) =>
      Effect.sync(() => {
        if (e.kind === "call" && e.phase === "narrate") live.push(e)
      }),
    ),
  )
  const historyOf = (msgs: readonly unknown[], traces: readonly MessageTrace[]) =>
    traces.filter((t) => t.zone === "history").map((t) => msgs[t.index])
  const shown = historyOf(live[0].msgs, live[0].trace!)
  assert.match(JSON.stringify(shown), /Turn 6\./)
  assert.doesNotMatch(JSON.stringify(shown), /Turn 3\./)
  const preview = (s: ReturnType<typeof open>) => {
    const p = previewNarrate({
      card: chat,
      rows: {},
      connection: { prefill: true, reasoningBack: false },
      budget: policy,
      facet: "story",
      storyId: StoryId.make(1),
      branchHead: null,
      storyPath: Log.chain(s.log, parent),
      nodeId: parent,
      input: { text: "Turn 7." },
    })
    return historyOf(p.messages, p.traces)
  }
  assert.deepEqual(preview(S), shown)
  const reopened = open()
  assert.deepEqual(preview(reopened), shown, "a restart cuts the same")
  policy = whole
  assert.match(JSON.stringify(preview(reopened)), /Turn 1\./)
})

test("projectReaderStream preserves strict wrapper identity for unchanged nodes when a new node is appended", () => {
  const initial = [
    { prose: "Opening prose.", proseStatus: "generated" as const, told: undefined, events: undefined },
    { prose: "", proseStatus: "omitted" as const, told: ["A step happened."], events: ["moved"] },
    { prose: "", proseStatus: "omitted" as const, told: undefined, events: ["stepped_2"] },
    { prose: "Third turn prose.", proseStatus: "generated" as const, told: undefined, events: undefined },
  ]
  const first = projectReaderStream(initial)
  const appended = [
    ...initial,
    { prose: "Fourth turn prose.", proseStatus: "generated" as const, told: undefined, events: undefined },
  ]
  const second = projectReaderStream(appended)

  assert.equal(second.length, 5)
  for (let i = 0; i < initial.length; i++) {
    assert.strictEqual(second[i], first[i], `unchanged node ${i} must keep exact ReaderItem object reference`)
  }
  assert.equal(second[4].kind, "turn")
  assert.strictEqual(second[4].node, appended[4])
})
