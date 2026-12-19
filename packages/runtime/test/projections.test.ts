// The path's three projections (projection.ts): the model transcript, its window, and the reader stream.
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, fakeText } from "@effect-tavern/provider"
import { Arbitrary, Effect, Schema, Stream } from "effect"
import { test } from "vite-plus/test"
import { upTo } from "../../provider/test/arbitraries.ts"
import { assemble, prepareCard } from "../src/assembly.ts"
import type { Card } from "../src/card.ts"
import { HANDOFF } from "../src/context-engine/prompts.ts"
import { derivedFor, makeTurnMemoCore } from "../src/derived.ts"
import { NodeId, StoryId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Event, type Events, type Store, type Turn } from "../src/session.ts"
import type { MessageTrace } from "../src/trace.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"
import { windowBudget, type WindowBudgetPolicy } from "../src/budget.ts"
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
const handoffs = (path: readonly Turn[]) =>
  new Map(path.flatMap((t) => (t.handoff ? [[t.id, t.handoff] as const] : [])))
const cut = (path: readonly Turn[], head: number, p: WindowBudgetPolicy) =>
  resolveDeterministicWindow(projectModelTranscript(path), handoffs(path), head, p)
const exchange = (e: TranscriptEntry) => (e.kind === "exchange" ? e.nodeId : undefined)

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
  // under the tightest budget the window keeps the four exchanges; the interlude counts for none of them
  const w = cut(path, 0, { ceiling: 0, prewarm: 0, keep: 4, stride: 1 })
  assert.deepEqual(
    w.entries.flatMap((e) => exchange(e) ?? []),
    [1, 2, 3, 4],
  )
  assert.equal(w.entries.at(-1)?.kind, "interlude")
  const text = narratorMessages(w)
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
  const roles = narratorMessages(cut([turn(0), struck, quiet], 0, windowBudget()))
    .slice(2)
    .map((m) => [m.role, m.text])
  assert.deepEqual(roles, [
    ["user", "continue"],
    ["system", "The dragon is dead."],
    ["assistant", "reply 1"],
  ])
})

test("the cut rests right after a handoff, the summary meeting the window with no gap", () => {
  const p: WindowBudgetPolicy = { ceiling: 60, prewarm: 40, keep: 4, stride: 1 }
  const cost = (path: readonly Turn[]) => projectModelTranscript(path)[0].tokens
  const seven = line(7, (id) => (id === 2 ? { handoff: "Act one." } : {}))
  const each = cost(seven)
  const q: WindowBudgetPolicy = { ...p, ceiling: each * 6, prewarm: each * 4 }
  const six = cut(seven.slice(0, 6), 0, q)
  assert.equal(six.cutAfter, undefined)
  assert.equal(six.uncovered, each * 3, "the tail past the handoff on #2")
  const w = cut(seven, 0, q)
  assert.equal(w.cutAfter, 2)
  assert.deepEqual(w.summary, { from: 0, to: 2, text: "Act one." })
  assert.equal(w.tokens, each * 4)
  assert.equal(w.uncovered, each * 4, "the handoff before the cut covers none of the window")
  // with no handoff to rest on, the window keeps the most that fits
  const bare = cut(line(7), 0, q)
  assert.equal(bare.cutAfter, 0)
  assert.equal(bare.summary, undefined)
  // a grown budget restores the history at once
  assert.equal(cut(seven, 0, { ...q, ceiling: each * 7 }).cutAfter, undefined)
})

test("a handoff a stride short of the epoch's start is no resting point: the cut never moves twice within a stride", () => {
  const path = line(12, (id) => (id === 0 ? { handoff: "The pier." } : {}))
  const each = projectModelTranscript(path)[1].tokens
  const p: WindowBudgetPolicy = { ceiling: each * 5, prewarm: 0, keep: 1, stride: each * 3 }
  const cuts = Array.from({ length: 12 }, (_, k) => cut(path.slice(0, k + 1), 0, p).cutAfter ?? -1)
  const moves = cuts.flatMap((c, k) => (k > 0 && c !== cuts[k - 1] ? [k] : []))
  for (let i = 1; i < moves.length; i++) assert.ok(moves[i] - moves[i - 1] >= 3, `moves at ${moves.join(", ")}`)
  assert.equal(
    cuts.find((c) => c >= 0),
    2,
    "the first move drops a stride, not the greeting alone",
  )
})

test("a window never opens on prose whose line it cut, and keeps a turn's prose however tight", () => {
  const path = line(5, (id) => (id === 3 ? { input: { text: "" } } : {}))
  const w = cut(path, 0, { ceiling: 0, prewarm: 0, keep: 2, stride: 1 })
  assert.equal(w.cutAfter, 1, "#3 is a passage's prose: the window opens on #2's line instead")
  assert.deepEqual(cut(line(1), 1000, { ceiling: 0, prewarm: 0, keep: 4, stride: 1 }).entries.length, 1)
})

// ───────── Properties of the cut ─────────
const paths = Arbitrary.array(
  Arbitrary.all({
    kind: Arbitrary.schema(Schema.Literals(["exchange", "passage", "step", "told", "after"])),
    size: upTo(60),
    handoff: Arbitrary.schema(Schema.Boolean),
  }),
  { maxLength: 40 },
).pipe(
  Arbitrary.map((nodes) =>
    nodes.map(({ kind, size, handoff }, id) => {
      const prose = [{ type: "text" as const, text: "p".repeat(size + 1) }]
      const base =
        kind === "step" || kind === "told"
          ? step(id, kind === "told" ? "t".repeat(size + 1) : undefined)
          : turn(id, {
              reply: prose,
              ...(kind === "passage" && { input: { text: "" } }),
              ...(kind === "after" && {
                amendments: [{ kind: "act", seed: 2, type: "x", patches: [], events: ["e"], narrative: ["after"] }],
              }),
            })
      return handoff ? { ...base, handoff: `up to ${id}` } : base
    }),
  ),
)
const budget = { path: paths, a: upTo(400), b: upTo(400), head: upTo(40), keep: upTo(5), stride: upTo(120) }
const policyOf = (ceiling: number, keep: number, stride: number): WindowBudgetPolicy => ({
  ceiling,
  prewarm: 0,
  keep,
  stride,
})

it.prop(
  "the cut is a pure function of the path, the head and the budget",
  budget,
  ({ path, a, head, keep, stride }) => {
    const p = policyOf(a, keep, stride)
    const w = resolveDeterministicWindow(projectModelTranscript(path), handoffs(path), head, p)
    const copy = structuredClone(path) // fresh turns: nothing memoized carries over
    assert.deepEqual(resolveDeterministicWindow(projectModelTranscript(copy), handoffs(copy), head, p), w)
  },
)

it.prop("the cut only moves back as the budget grows", budget, ({ path, a, b, head, keep, stride }) => {
  const entries = projectModelTranscript(path)
  const at = (ceiling: number) =>
    entries.length -
    resolveDeterministicWindow(entries, handoffs(path), head, policyOf(ceiling, keep, stride)).entries.length
  assert.ok(at(Math.max(a, b)) <= at(Math.min(a, b)))
  assert.equal(at(Infinity), 0)
})

it.prop("interludes never count toward the exchanges a cut keeps", budget, ({ path, a, head, keep, stride }) => {
  const entries = projectModelTranscript(path)
  const w = resolveDeterministicWindow(entries, handoffs(path), head, policyOf(a, keep, stride))
  const all = entries.filter((e) => e.kind === "exchange").length
  const kept = w.entries.filter((e) => e.kind === "exchange").length
  assert.ok(kept >= Math.min(all, Math.max(1, keep)))
  // the same steps with nothing told keep the same exchanges
  const silent = path.map((t) => (t.proseStatus === "omitted" ? { ...t, pre: { ...t.pre!, narrative: [] } } : t))
  const bare = projectModelTranscript(silent)
  const tight = (es: readonly TranscriptEntry[]) =>
    resolveDeterministicWindow(es, new Map(), 0, policyOf(0, keep, stride)).entries.flatMap((e) => exchange(e) ?? [])
  assert.deepEqual(tight(entries), tight(bare))
})

it.prop(
  "a cut never lands inside an interlude: what it keeps is whole entries from one on",
  budget,
  ({ path, a, head, keep, stride }) => {
    const entries = projectModelTranscript(path)
    const w = resolveDeterministicWindow(entries, handoffs(path), head, policyOf(a, keep, stride))
    const start = entries.length - w.entries.length
    // the very entries, so an interlude is kept with every step it folds or dropped with all of them
    w.entries.forEach((e, i) => assert.equal(e, entries[start + i]))
    const last = entries[start - 1]
    assert.equal(w.cutAfter, last && (last.kind === "exchange" ? last.nodeId : last.toNode))
  },
)

// Every exchange carries its line here, so a window holding more than `keep` exchanges is one `keep` did not hold.
const appending = { path: paths, more: paths, ceiling: upTo(600), head: upTo(40), keep: upTo(4), stride: upTo(160) }
it.prop(
  "between handoffs, appended turns move the cut at most once per stride, a stride on each time",
  appending,
  ({ path, more, ceiling, head, keep, stride }) => {
    const lined = (t: Turn): Turn => (t.input.text ? t : { ...t, input: { text: "go" } })
    const base = path.map(lined)
    const tail = more.map((t, i) => lined({ ...t, id: NodeId.make(base.length + i) })) // their handoffs never land
    const p = policyOf(ceiling, keep, stride)
    const s = Math.max(1, stride)
    const runs: { cut: number; total: number }[][] = [[]]
    for (let k = 0; k <= tail.length; k++) {
      const entries = projectModelTranscript([...base, ...tail.slice(0, k)])
      const total = entries.reduce((sum, e) => sum + e.tokens, 0)
      const w = resolveDeterministicWindow(entries, handoffs(base), head, p)
      const free = w.entries.filter((e) => e.kind === "exchange").length > Math.max(1, keep)
      if (free) runs.at(-1)!.push({ cut: total - (w.tokens - head), total })
      else if (runs.at(-1)!.length) runs.push([])
    }
    for (const run of runs)
      for (let a = 0; a < run.length; a++) {
        let moves = 0
        for (let b = a + 1; b < run.length; b++) {
          if (run[b].cut === run[b - 1].cut) continue
          moves++
          assert.ok(run[b].cut > run[b - 1].cut, "the cut only moves on")
          if (run[b - 1].cut > 0) assert.ok(run[b].cut - run[b - 1].cut >= s, "a move is at least a stride")
          assert.ok(moves <= 1 + (run[b].total - run[a].total) / s, "at most one move per stride of growth")
        }
      }
  },
)

test("past its last handoff the cut moves a stride at a time and holds between, the prefix unchanged", () => {
  const path = line(30)
  const each = projectModelTranscript(path)[1].tokens
  const p: WindowBudgetPolicy = { ceiling: each * 10, prewarm: 0, keep: 2, stride: each * 3 }
  const cuts = Array.from({ length: 30 }, (_, k) => cut(path.slice(0, k + 1), 0, p).cutAfter ?? -1)
  // the greeting costs less than a turn: the first marks fall on the turns a stride on from the epoch's start
  const moves = cuts.flatMap((c, k) => (k > 0 && c !== cuts[k - 1] ? [k] : []))
  assert.ok(moves.length >= 5)
  for (let i = 1; i < moves.length; i++) assert.ok(moves[i] - moves[i - 1] >= 3, `moves at ${moves.join(", ")}`)
  // a handoff that fits is where it rests: the summary meets the window
  const handed = path.map((t) => (t.id === 12 ? { ...t, handoff: "Up to twelve." } : t))
  const w = cut(handed.slice(0, 22), 0, p)
  assert.deepEqual([w.cutAfter, w.summary?.text], [12, "Up to twelve."])
})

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
  const policy: WindowBudgetPolicy = { ceiling: 0, prewarm: 0, keep: 4, stride: 1 }
  const S = makeSession({ card: walk, rows: () => plain, model, preparePure: bunPreparePure, policy })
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
  await go(S.perform({ kind: "advance", input: { text: "How do you fare?" } }))

  const nodes = S.timeline().nodes
  assert.equal(nodes.length, 26)
  assert.equal(nodes.filter((n) => n.proseStatus === "omitted").length, 20)
  const path = Log.chain(S.log, steps[19])
  const interludes = projectModelTranscript(path).filter((e) => e.kind === "interlude")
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
  assert.ok(!sent.includes("The road begins."), "the greeting is what the tightest budget cuts")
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
  assert.equal(first[first.indexOf("I strike.") + 1], told)
  await go(S.perform({ kind: "advance", input: { text: "I look around." } }))
  const next = prompts.at(-1)!
  const at = next.indexOf("I strike.")
  assert.deepEqual(next.slice(at, at + 3), ["I strike.", told, "Reply 1."])
})

test("the same path, head and budget cut the same live, in a preview and after a restart; a grown budget restores it", async () => {
  let saved: Log.Snapshot<Turn> | undefined
  const store: Store = { read: () => saved, write: (_c, log) => void (saved = Log.snapshot(log)) }
  const whole: WindowBudgetPolicy = { ceiling: Infinity, prewarm: Infinity, keep: 2, stride: 1 }
  let policy = whole
  const model = fake((o) => {
    const d = readStage(o)
    if (fakeText(o.prompt.at(-1)!).endsWith(HANDOFF))
      return { text: JSON.stringify({ handoff: "Earlier, at the pier." }) }
    return d.phase === "narrate" ? { text: "The mist thickens around the stone pier. ".repeat(3) } : defaultAnswer(d)
  })
  const open = () => makeSession({ card: chat, rows: () => ({}), model: () => model, store, policy: () => policy })
  const S = open()
  laid(S, { text: "The pier." })
  const one = await go(S.perform({ kind: "advance", input: { text: "Turn 1." } }))
  const head = derivedFor(makeTurnMemoCore(), assemble(prepareCard(chat, 0), {}), () => policy)
    .at([])
    .window().tokens
  const each = projectModelTranscript(Log.chain(S.log, one.id))[1].tokens
  policy = { ceiling: head + Math.floor(3.5 * each), prewarm: head + 2 * each, keep: 2, stride: 1 }
  let parent = one.id
  for (const i of [2, 3, 4, 5, 6]) {
    parent = (await go(S.perform({ kind: "advance", parent, input: { text: `Turn ${i}.` } }))).id
    const handoff = S.prepareHandoff(parent)
    if (handoff) await Effect.runPromise(Stream.runDrain(handoff))
  }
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
  assert.match(JSON.stringify(shown), /<story_summary>\\nEarlier, at the pier\./)
  assert.doesNotMatch(JSON.stringify(shown), /Turn 1\./)
  const preview = (s: ReturnType<typeof open>) => {
    const p = previewNarrate({
      card: chat,
      rows: {},
      connection: { prefill: true, reasoningBack: false },
      budget: { ...windowBudget(), ...policy },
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
  const grown = JSON.stringify(preview(reopened))
  assert.match(grown, /Turn 1\./)
  assert.doesNotMatch(grown, /<story_summary>/)
})
