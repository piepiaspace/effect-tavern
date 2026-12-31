// What crosses a passage's boundary (epoch.ts): a chapter closes the transcript and the story remembers what came before;
// after a reset no model reads a word, a note or a state from before it, on the reset's own opening beat, on every way
// that beat is run again, and on every turn since. The probes are the real ones, native and scripted.
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { resolveAgents } from "../src/agents/index.ts"
import { decodeCard, type Boundary } from "../src/card.ts"
import { historyOf } from "../src/capabilities/engine.ts"
import { dreamSlice } from "../src/capabilities/dream.ts"
import { DREAM } from "../src/context-engine/prompts.ts"
import { stageView } from "../src/context-engine/stage-view.ts"
import { memoryEpoch, transcriptEpoch } from "../src/epoch.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, outcome } from "../src/session.ts"
import { compileState } from "../src/state.ts"
import { committed, laid } from "../support/perform.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const KINDS = ["chapter", "reset"] as const satisfies readonly Boundary[]
/** Each word stands only where the story put it: the queries below look for others. */
const PAST = "黑帆号沉在礁外"
const NOTE = "船长把钥匙给了我"
const agents = resolveAgents({
  "builtin:narrator": { packs: { narrate: true } },
  "builtin:worldkeeper": { packs: { recall: true, settlement: true, memory: true } },
})
const dawn = [
  { op: "replace" as const, path: "/clock", value: 7 },
  { op: "replace" as const, path: "/omen", value: "平静" },
]
const { heading: _heading, ...noHeading } = chat
const cardOf = (boundary: Boundary) =>
  decodeCard({
    ...noHeading,
    state: {
      schema: {
        type: "object",
        properties: { clock: { type: "integer" }, omen: { type: "string" }, days: { type: "integer" } },
        required: ["clock", "omen", "days"],
      },
      initial: { clock: 7, omen: "平静", days: 1 },
    },
    greetings: [{ text: "早安。" }],
    // something to look up on every turn, so lookup asks even where no note is left
    lore: [{ id: "lamp", title: "灯塔", summary: "灯塔的来历", layers: ["灯塔建于百年前。"], activation: "on_demand" }],
    passages: [{ when: { path: "clock", op: "gte", value: 24 }, note: "新的一天。", boundary, patches: dawn }],
    pipeline: { lookup: true, narrate: true, record: true, polish: false, theater: false, offstage: true },
  })

type Stage = "lookup" | "narrate" | "record"
const stageOf = (o: FakeCall): Stage | "dream" => {
  if (o.prompt.some((m) => fakeText(m).includes(DREAM.slice(0, 80)))) return "dream"
  if (o.tools?.some((t) => t.name === "deliver")) return "narrate"
  return o.prompt.some((m) => fakeText(m).startsWith("<scene>")) ? "record" : "lookup"
}
const script = (old: number) => `
  const tried = async (read) => { try { return await read() } catch (e) { return String(e) } };
  const h = host.history;
  return { kind: "inspect", value: {
    search: h && await tried(() => h.search("礁外")),
    recent: h && await tried(() => h.recent(10)),
    window: h && await tried(() => h.window(${old}, { before: 5, after: 5 })),
    diff: await tried(() => host.state.diff(${old})),
    last: await tried(() => host.state.diff()),
  } };`
const probes = (old: number) => [
  { name: "history_search", input: { query: "礁外" } },
  { name: "history_recent", input: { count: 10 } },
  { name: "history_read", input: { nodeIds: [old] } },
  { name: "notes_list", input: {} },
  { name: "notes_read", input: { keys: ["旧案"] } },
  { name: "state_diff", input: { sinceNodeId: old } },
  { name: "state_diff", input: {} },
  { name: "code_run", input: { code: script(old) } },
]

/** A story up to its passage's opening beat: `old`, a turn with its note, then the turn whose record sets the passage off. */
const play = (boundary: Boundary) => {
  const seen: { stage: Stage; tools: readonly string[]; text: string }[] = []
  let old: NodeId | undefined
  let close = false
  const session = makeSession({
    card: cardOf(boundary),
    rows: () => ({}),
    agents: () => agents,
    runCodeModeEffect: bunRunCodeModeEffect,
    model: () =>
      fake((o) => {
        const stage = stageOf(o)
        if (stage === "dream") return { text: "{}" }
        const offered = new Set((o.tools ?? []).map((t) => t.name))
        if (!o.prompt.some((m) => m.role === "tool")) {
          const toolCalls = probes(old!).filter((c) => offered.has(c.name))
          if (toolCalls.length) return { text: "", toolCalls }
        }
        seen.push({ stage, tools: [...offered], text: JSON.stringify(o.prompt) })
        if (stage === "narrate") return { text: "", toolCalls: [{ name: "deliver", input: { text: "晨光。" } }] }
        const input = stage === "lookup" ? { deliver: [] } : close ? { state: { clock: 24, omen: "血月" } } : {}
        if (stage === "record") close = false
        return { text: "", toolCalls: [{ name: "commit", input }] }
      }),
  })
  return Effect.gen(function* () {
    const root = laid(session, { text: "早安。" }).node!.id
    const told = (old = laid(session, { text: PAST }, root).node!.id)
    committed(session.perform({ kind: "setNote", node: told, key: "旧案", summary: "钥匙", body: NOTE }))
    close = true
    const opening = yield* outcome(session.perform({ kind: "advance", parent: told, input: { text: "睡吧。" } }))
    assert.equal(opening.boundary, boundary)
    assert.equal(opening.proseStatus, "generated")
    const drain = () => seen.splice(0)
    return { session, eve: opening.parent!, opening: opening.id, drain }
  })
}
/** What a stage read of the time before the boundary: its words, its notes, a diff from one of its turns. */
const reach = (seen: ReturnType<Effect.Success<ReturnType<typeof play>>["drain"]>) =>
  Object.fromEntries(
    seen.map(({ stage, text }) => [
      stage,
      { past: text.includes(PAST), note: text.includes(NOTE), refused: /is not on this branch/.test(text) },
    ]),
  )
const all = { past: true, note: true, refused: false }

it.effect("a chapter is looked back over by every stage, a reset by none, from its own opening beat on", () =>
  Effect.forEach(
    KINDS,
    (kind) =>
      Effect.gen(function* () {
        const { session, eve, opening, drain } = yield* play(kind)
        const none = { past: false, note: false, refused: true }
        const expected = kind === "chapter" ? all : none
        // the last three calls: the opening beat's own lookup, narration and record
        const beat = drain().slice(-3)
        assert.deepEqual(
          beat.map((b) => b.stage),
          ["lookup", "narrate", "record"],
        )
        assert.deepEqual(reach(beat), { lookup: expected, narrate: expected, record: expected }, `${kind} opening`)

        const next = yield* outcome(session.perform({ kind: "advance", parent: opening, input: { text: "早。" } }))
        const after = drain()
        // a boundary changes what the probes find, never which there are: the head a provider caches stays whole
        assert.deepEqual(
          beat.map((b) => b.tools),
          after.map((b) => b.tools),
        )
        assert.deepEqual(reach(after), { lookup: expected, narrate: expected, record: expected }, `${kind} next turn`)

        // the beat written again stands where it stood
        yield* outcome(session.perform({ kind: "swipe", node: opening }))
        assert.deepEqual(reach(drain()), { lookup: expected, narrate: expected, record: expected }, `${kind} swipe`)
        const reword = yield* outcome(session.perform({ kind: "reword", node: opening }))
        assert.equal(reword.boundary, kind)
        assert.deepEqual(reach(drain()), { narrate: expected, record: expected }, `${kind} reword`)

        // the inspector lists what is in force on the node it opens, and an old node still has its own
        const keys = (id: NodeId) => session.detail(id).notes.map((n) => n.key)
        assert.deepEqual(keys(eve), ["旧案"])
        for (const id of [opening, next.id, reword.id]) assert.deepEqual(keys(id), kind === "chapter" ? ["旧案"] : [])
        assert.equal(session.note(eve, "旧案").body, NOTE)
      }),
    { discard: true },
  ),
)

test("a note of a new life cites only its own turns, and one under an old key starts afresh", () => {
  const s = makeSession({ card: chat, rows: () => ({}), model: () => fake(() => ({ text: "" })) })
  const root = laid(s, { text: PAST }).node!.id
  const set = (node: NodeId, body: string) =>
    committed(s.perform({ kind: "setNote", node, key: "旧案", summary: "案", body }))
  set(root, NOTE)
  const chapter = laid(s, { text: "第二章。" }, root, { boundary: "chapter" }).node!.id
  set(chapter, "续记。")
  assert.deepEqual(s.detail(chapter).notes[0].turnRefs, [root])
  const reset = laid(s, { text: "又是清晨。" }, chapter, { boundary: "reset" }).node!.id
  assert.throws(() => s.note(reset, "旧案"), /no note/)
  assert.throws(() => committed(s.perform({ kind: "forgetNote", node: reset, key: "旧案" })), /no such note/)
  set(reset, "新记。")
  const [note] = s.detail(reset).notes
  assert.deepEqual([note.turnRefs, note.supersedes], [[reset], undefined])
  assert.equal(s.note(chapter, "旧案").body, "续记。")
})

it.effect("a chapter's close is dreamt with it; a reset leaves the old life's turns out of every slice", () =>
  Effect.gen(function* () {
    const dreams: string[] = []
    let refs: number[] = []
    const s = makeSession({
      card: { ...chat, pipeline: { dream: true, offstage: true } },
      rows: () => ({}),
      model: () =>
        fake((o) => {
          if (stageOf(o) !== "dream") return defaultAnswer(readStage(o), { options: [] })
          dreams.push(o.prompt.map(fakeText).join("\n"))
          return { text: JSON.stringify({ notes: [{ key: "日/一", summary: "一", body: "记。", turnRefs: refs }] }) }
        }),
    })
    const eve = laid(s, { text: PAST }).node!.id
    const chapter = laid(s, { text: "第二章。" }, eve, { boundary: "chapter" }).node!.id
    refs = [eve]
    yield* Stream.runDrain(s.prepareDream(chapter)!)
    assert.ok(dreams.at(-1)!.includes(PAST))
    assert.deepEqual(s.detail(chapter).notes[0].turnRefs, [eve])

    // the reset's own beat has nothing behind it to close, so it starts no dream by itself
    const reset = laid(s, { text: "又是清晨。" }, eve, { boundary: "reset" }).node!.id
    assert.equal(s.detail(reset).freshTurns, 1)
    assert.equal(s.prepareDream(reset), undefined)
    const later = laid(s, { text: "早餐。" }, reset).node!.id
    // a change citing the old life is refused; the slice then stays to be read again
    const failed = yield* Effect.result(Stream.runDrain(s.prepareDream(later, true)!))
    assert.equal(failed._tag, "Failure")
    refs = [reset]
    yield* Stream.runDrain(s.prepareDream(later, true)!)
    for (const text of dreams.slice(-2)) {
      assert.ok(!text.includes(PAST) && text.includes("又是清晨。") && text.includes("早餐。"), text)
      assert.ok(!text.includes(NOTE))
    }
    const marks = [eve, reset, later].map((id) => s.log.nodes.get(id)!.dreamt)
    assert.deepEqual(marks, [undefined, undefined, true])
    assert.ok(s.prepareDream(eve, true), "the old life is still dreamt where it stands")
  }),
)

test("a failure before a reset does not hold the new life's dream back, and long play in it still starts one", () => {
  const LONG = "雾港的夜里，她数着出口。".repeat(1400)
  const s = makeSession({ card: chat, rows: () => ({}), model: () => fake(() => ({ text: "invalid" })) })
  const eve = laid(s, { text: LONG }).node!.id
  assert.ok(s.prepareDream(eve))
  const reset = laid(s, { text: "清晨。" }, eve, { boundary: "reset" }).node!.id
  const short = laid(s, { text: "早餐。" }, reset).node!.id
  assert.equal(s.prepareDream(short), undefined, "the old life's tokens are not this one's")
  const long = laid(s, { text: LONG }, short).node!.id
  assert.ok(s.prepareDream(long))
})

const turns = (at: Partial<Record<number, Boundary>>) => {
  const { path, evidence } = historyOf(
    [3, 6, 8, 9].map((id) => ({ id, prose: `Dock ${id}.` })),
    [],
  )
  const set = (value: number) => ({
    patches: [{ op: "replace" as const, path: "/tide", value }],
    events: [] as string[],
  })
  // each node's opening patch, then what its record found: 30/31, 60/61, 80/81, 90/91
  const settled = path.map((t): Turn => ({
    ...t,
    pre: set(t.id * 10),
    record: set(t.id * 10 + 1),
    ...(at[t.id] && { boundary: at[t.id] }),
  }))
  return { path: settled, evidence }
}
const tide = compileState({
  schema: { type: "object", properties: { tide: { type: "integer" } }, required: ["tide"] },
  initial: { tide: 0 },
})

test("the two epochs: a chapter cuts what is read unasked, a reset what is remembered, and an opening counts already", () => {
  const ids = (list: readonly Turn[]) => list.map((t) => t.id as number)
  const cut = (at: Partial<Record<number, Boundary>>, opens?: Boundary) => {
    const { path } = turns(at)
    return [ids(transcriptEpoch(path, opens)), ids(memoryEpoch(path, opens))]
  }
  assert.deepEqual(cut({}), [
    [3, 6, 8, 9],
    [3, 6, 8, 9],
  ])
  assert.deepEqual(cut({ 6: "reset", 8: "chapter" }), [
    [8, 9],
    [6, 8, 9],
  ])
  assert.deepEqual(cut({ 6: "chapter", 8: "reset" }), [
    [8, 9],
    [8, 9],
  ])
  assert.deepEqual(cut({ 6: "reset" }, "chapter"), [[], [6, 8, 9]])
  assert.deepEqual(cut({}, "reset"), [[], []])
  const slice = dreamSlice(turns({ 8: "reset" }).path)!
  assert.deepEqual([ids(slice.fresh), slice.anchor, ids(slice.path)], [[8, 9], 9, [3, 6, 8, 9]])
})

test("a state diff stands on a remembered turn, or on what the new life opened with, and the state keeps folding", () => {
  const view = (at: Partial<Record<number, Boundary>>, upTo: number, now: number, opens?: Boundary) => {
    const { path, evidence } = turns(at)
    const anchorPath = path.slice(0, path.findIndex((t) => t.id === upTo) + 1)
    return stageView({
      anchorPath,
      evidence,
      compiled: tide,
      state: { tide: now },
      ...(opens && { transcript: memoryEpoch(anchorPath, opens) }),
    }).state!
  }
  const to = (value: number) => [{ op: "replace", path: "/tide", value }]
  // on the reset's own node, its record's view: opened on 80, now at 80
  assert.deepEqual(view({ 8: "reset" }, 8, 80).diff(), [])
  // the turn after it: what the reset's node came to since it opened
  assert.deepEqual(view({ 8: "reset" }, 8, 81).diff(), to(81))
  assert.deepEqual(view({ 8: "chapter" }, 8, 80).diff(), to(80))
  assert.deepEqual(view({ 8: "reset" }, 9, 81).diff(), [], "a remembered predecessor is the one it stands on")
  // the turn that opens on it, not on the path yet
  assert.deepEqual(view({}, 6, 80, "reset").diff(), [])
  for (const s of [view({ 8: "reset" }, 9, 91), view({}, 9, 91, "reset")])
    assert.throws(() => s.diff(NodeId.make(6)), /not on this branch/)
  assert.deepEqual(view({ 8: "chapter" }, 9, 91).diff(NodeId.make(6)), to(91))
  assert.deepEqual(view({ 8: "reset" }, 9, 91).diff(NodeId.make(8)), to(91))
  // the story's start is the card's, no turn of an old life
  assert.deepEqual(view({ 8: "reset" }, 9, 91).diff(null), to(91))
})

test("a view given no transcript reads what the story remembers, so a new caller cannot reach past a reset", () => {
  const read = (kind: Boundary) => {
    const { path, evidence } = turns({ 8: kind })
    const { history } = stageView({ anchorPath: path, evidence })
    return {
      search: history!.search("dock", { limit: 1 }).hits.length + history!.search("dock").hits.length,
      recent: history!.recent(10).map((t) => t.nodeId as number),
    }
  }
  assert.deepEqual(read("chapter"), { search: 5, recent: [3, 6, 8, 9] })
  assert.deepEqual(read("reset"), { search: 3, recent: [8, 9] })
})
