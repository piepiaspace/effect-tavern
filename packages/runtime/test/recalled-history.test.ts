// An earlier turn handed to the narrator word for word (#390): Worldkeeper's loop finds it and names it by id, the host
// checks the id and supplies the words, the node keeps the id alone, and every run of that turn reads the same passage.
import { it } from "@effect/vitest"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { Effect, Exit, Stream } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { resolveAgents, type CapabilityPack } from "../src/agents/index.ts"
import { windowBudget } from "../src/budget.ts"
import { decodeCard } from "../src/card.ts"
import { utf8Bytes } from "../src/context-engine/evidence.ts"
import { lookupCommit } from "../src/context-engine/lookup-commit.ts"
import { DREAM } from "../src/context-engine/prompts.ts"
import { MAX_RECALLED_HISTORY_BYTES, recalledTurns, retiredTurns } from "../src/context-engine/recalled-history.ts"
import { memoryEpoch } from "../src/epoch.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, outcome } from "../src/session.ts"
import { laid } from "../support/perform.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const VOW = "我以灯塔的火起誓，潮水退尽之前绝不离开。"
const ANSWER = "老人把铜铃系在门上，没有应声。"
const OOC = "写得克制一点"
const SCENE = "雾港的夜里，她数着出口。".repeat(30) // some 450 tokens
const card = decodeCard({
  id: "vow",
  title: "灯塔",
  fiction: [],
  greetings: [{ text: "雾起了。" }],
  // something to look up on every turn, so lookup always asks
  lore: [{ id: "lamp", title: "灯塔", summary: "灯塔的来历", layers: ["灯塔建于百年前。"], activation: "on_demand" }],
  guard: [],
  pipeline: { lookup: true, narrate: true, record: false, polish: false, theater: false, offstage: false },
})
const text = (o: FakeCall) => o.prompt.map(fakeText).join("\n")
const uses = (name: string, input: unknown): FakeReply => ({ text: "", toolCalls: [{ name, input }] })
const PASSAGE = /<recalled_history>[\s\S]*?<\/recalled_history>/

/** A story whose vow has left a small window, its lookup answering as `lookup` says. */
const play = (o: {
  readonly recall?: boolean
  readonly lookup: (call: FakeCall, vow: NodeId) => FakeReply
  readonly down?: () => boolean
}) => {
  const looked: FakeCall[] = []
  const narrated: string[] = []
  let vow = NodeId.make(0)
  const S = makeSession({
    card,
    rows: () => ({}),
    budget: () => windowBudget({ install: { ceiling: 1200 } }),
    agents: () => resolveAgents({ "builtin:worldkeeper": { packs: { recall: o.recall !== false } } }),
    model: () =>
      fake((call) => {
        if (text(call).includes(DREAM.slice(0, 80)))
          return { text: JSON.stringify({ chronicle: [{ text: "主角在灯塔起誓留守。", turnRefs: [vow] }] }) }
        const doc = readStage(call)
        if (doc.phase === "lookup") {
          looked.push(call)
          return o.lookup(call, vow)
        }
        if (doc.phase !== "narrate") return defaultAnswer(doc)
        narrated.push(text(call))
        if (o.down?.()) throw new Error("away")
        return { text: narrated.length === 1 ? ANSWER : SCENE }
      }),
  })
  const act = (parent: NodeId, line: string, note?: string) =>
    outcome(S.perform({ kind: "advance", parent, input: { text: line, ...(note && { note }) } }))
  return Effect.gen(function* () {
    const root = laid(S, card.greetings[0]).node!.id
    vow = (yield* act(root, VOW, OOC)).id
    yield* Stream.runDrain(S.perform({ kind: "dream", node: vow }))
    const on = (parent: NodeId) => Effect.map(act(parent, "继续。"), (n) => n.id)
    const head = yield* on(vow).pipe(Effect.flatMap(on), Effect.flatMap(on), Effect.flatMap(on))
    looked.length = narrated.length = 0
    return { S, act, vow, head, looked, narrated }
  })
}

it.effect(
  "a loop finds the turn, a narrator with no tools reads it word for word, and every rerun reads the same",
  () =>
    Effect.gen(function* () {
      let down = false
      const { S, vow, head, looked, narrated } = yield* play({
        down: () => down,
        lookup: (call, id) => {
          const seen = JSON.stringify(call.prompt)
          if (seen.includes(ANSWER)) return uses("commit", { deliver: [], historyRefs: [id, id] })
          return seen.includes("snippet")
            ? uses("history_read", { nodeIds: [id] })
            : uses("history_search", { query: "起誓" })
        },
      })
      down = true
      const exit = yield* Effect.exit(
        Stream.runDrain(S.perform({ kind: "advance", parent: head, input: { text: "你还记得吗？" } })),
      )
      assert.ok(Exit.isFailure(exit))
      // the lookup was told what is out there, and asked for ids, never for words
      const asked = text(looked[0])
      assert.match(asked, new RegExp(`<chronicle>\\n主角在灯塔起誓留守。 \\[turns: #${vow}\\]\\n</chronicle>`))
      assert.match(asked, /historyRefs/)
      assert.match(JSON.stringify(looked[0].tools?.find((t) => t.name === "commit")), /historyRefs/)

      const failed = S.log.nodes.get(S.log.head!)!
      assert.deepEqual(failed.recalledHistory, [vow])
      assert.equal(failed.recalledHistorySnapshot?.length, 1)
      assert.ok(!JSON.stringify(failed).includes(OOC), "the frozen snapshot never carries off-stage notes")
      const block = PASSAGE.exec(narrated.at(-1)!)?.[0] ?? ""
      assert.ok(block.includes(`<turn id="${vow}" number="1">\nPlayer's line: ${VOW}\n\n${ANSWER}\n</turn>`), block)
      assert.ok(
        narrated.at(-1)!.indexOf("<input>") < narrated.at(-1)!.indexOf(block),
        "it stands in the turn's own zone",
      )
      assert.ok(!narrated.at(-1)!.includes(OOC), "a note to the narrator was no part of the story")
      assert.equal(narrated.at(-1)!.split(VOW).length, 2, "the vow stands once: it has left the window")

      // a retry in place, then a version beside it: no lookup, the same passage
      down = false
      const lookups = looked.length
      const t = yield* outcome(S.perform({ kind: "runStage", node: failed.id, stage: "narrate" }))
      assert.equal(PASSAGE.exec(narrated.at(-1)!)?.[0], block)
      const reworded = yield* outcome(S.perform({ kind: "reword", node: t.id }))
      assert.equal(PASSAGE.exec(narrated.at(-1)!)?.[0], block)
      const edited = yield* outcome(S.perform({ kind: "edit", node: t.id, text: "他点了点头。" }))
      for (const node of [t, reworded, edited]) assert.deepEqual(node.recalledHistory, [vow])
      assert.equal(looked.length, lookups)
      // a swipe looks up afresh
      const swiped = yield* outcome(S.perform({ kind: "swipe", node: t.id }))
      assert.ok(looked.length > lookups)
      assert.deepEqual(swiped.recalledHistory, [vow])

      // the inspector is given the passage the narrator read
      assert.deepEqual(S.detail(t.id).recalledHistory, [{ nodeId: vow, turn: 1, input: VOW, prose: ANSWER }])
    }),
)

it.effect("one request is never asked for a node id, and a new life's loop has none to give", () =>
  Effect.gen(function* () {
    const direct = yield* play({ recall: false, lookup: () => ({ text: JSON.stringify({ deliver: [] }) }) })
    const plain = yield* direct.act(direct.head, "你还记得吗？")
    assert.equal(direct.looked.length, 1)
    assert.doesNotMatch(JSON.stringify(direct.looked[0]), /historyRefs|<chronicle>/)
    assert.equal(plain.recalledHistory, undefined)

    let refs: number[] = []
    const looping = yield* play({
      lookup: () => uses("commit", { deliver: [], ...(refs.length && { historyRefs: refs }) }),
    })
    const { S, act, vow, head, looked } = looping
    // still in the window: the narrator reads it there, once
    refs = [head]
    assert.equal((yield* act(head, "你还记得吗？")).recalledHistory, undefined)
    refs = []
    const reset = laid(S, { text: "又是清晨。" }, head, { boundary: "reset" }).node!.id
    looked.length = 0
    yield* act(reset, "你还记得吗？")
    assert.doesNotMatch(JSON.stringify(looked[0]), /historyRefs|<chronicle>/)
    assert.ok(!text(looked[0]).includes(`#${vow}`))
  }),
)

const turn = (id: number, extra: Partial<Turn> = {}): Turn => ({
  id: NodeId.make(id),
  parent: id ? NodeId.make(id - 1) : null,
  input: { text: `line ${id}` },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: `prose ${id}` }],
  theaters: {},
  ...extra,
})
const silent = { input: { text: "" }, reply: [], proseStatus: "omitted" as const }

test("the host takes only turns this branch remembers, passes over those already read, and holds the count", () => {
  // 0 and 1 are a past life; 4 says nothing; 8 and 9 are in the window
  const path = Array.from({ length: 10 }, (_, i) => turn(i, i === 2 ? { boundary: "reset" } : i === 4 ? silent : {}))
  const window = new Set([8, 9].map((id) => NodeId.make(id)))
  const at = { path, boundary: undefined, activeWindowIds: window }
  const remembered = new Set(memoryEpoch(path).map((t) => t.id))
  const { schema, loopSchema, validateCommit } = lookupCommit(
    { planDeliveries: () => ({ ok: true, value: [] }) },
    new Map(),
    undefined,
    { remembered, retired: retiredTurns(at) },
  )
  const check = (historyRefs: number[]) => {
    const out = validateCommit({ deliver: [], historyRefs })
    return out.ok ? out.value.history : out.message
  }
  assert.deepEqual(check([7, 3, 7, 5]), [3, 5, 7], "once each, in the story's order")
  assert.deepEqual(check([9, 4, 6]), [6], "one in the window or with no words is passed over")
  for (const id of [0, 1, 42, -1, 2.5])
    assert.match(String(check([3, id])), /not a turn this story remembers/, `#${id}`)
  assert.deepEqual(check([2, 3, 5, 6, 8, 9]), [2, 3, 5, 6])
  assert.match(String(check([2, 3, 5, 6, 7])), /at most 4/)
  assert.deepEqual([...retiredTurns({ ...at, boundary: "reset" })], [])
  assert.deepEqual(
    [...retiredTurns({ path, boundary: "chapter" })],
    [2, 3, 5, 6, 7, 8, 9],
    "a chapter retires them all",
  )

  const fields = (s: typeof schema) => Object.keys(s.fields)
  const packs = (...of: CapabilityPack[]) => new Set(of)
  assert.deepEqual(fields(schema), ["deliver"])
  assert.deepEqual(fields(loopSchema(packs("lore"))), ["deliver"])
  assert.deepEqual(fields(loopSchema(packs("lore", "history"))), ["deliver", "historyRefs"])
})

test("four long turns stay within 12 KiB together, the short one whole and the cut ones marked", () => {
  const long = '🌊"雾\n'.repeat(20_000)
  const path = [
    turn(0, { reply: [{ type: "text", text: long }] }),
    turn(1),
    turn(2, { input: { text: long, note: OOC }, reply: [{ type: "text", text: long }] }),
    turn(3, { ...silent, facts: long }),
  ]
  const all = recalledTurns(
    path,
    path.map((t) => t.id),
  )
  assert.deepEqual(
    all.map((t) => [t.nodeId, t.truncated ?? false]),
    [
      [0, true],
      [1, false],
      [2, true],
      [3, true],
    ],
  )
  assert.equal(all[1].prose, "prose 1")
  assert.ok(!JSON.stringify(all).includes(OOC))
  assert.ok(utf8Bytes(JSON.stringify(all)) <= MAX_RECALLED_HISTORY_BYTES)
  assert.ok(all[0].prose.length > 500 && all[2].input.length > 100 && all[2].prose.length > 100)
  assert.ok((all[3].told?.[0].length ?? 0) > 500, "what the world told is cut like the rest")
  const halves = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (const t of all) assert.doesNotMatch([t.input, ...(t.told ?? []), t.prose].join("\n"), halves)
  // alone, a turn that fits is whole
  assert.deepEqual(recalledTurns(path, [path[1].id]), [{ nodeId: 1, turn: 2, input: "line 1", prose: "prose 1" }])
})

it.effect(
  "P0-3: with zero on_demand lore and zero notes, agent lookup still wakes across a chapter to recall retired prose, while direct lookup skips",
  () =>
    Effect.gen(function* () {
      const bareCard = decodeCard({
        id: "bare-vow",
        title: "灯塔",
        fiction: [],
        greetings: [{ text: "雾起了。" }],
        lore: [],
        guard: [],
        pipeline: { lookup: true, narrate: true, record: false, polish: false, theater: false, offstage: false },
      })
      const looked: FakeCall[] = []
      const narrated: string[] = []
      let vowId = NodeId.make(0)
      const makeStory = (recall: boolean) =>
        makeSession({
          card: bareCard,
          rows: () => ({}),
          agents: () => resolveAgents({ "builtin:worldkeeper": { packs: { recall } } }),
          model: () =>
            fake((call) => {
              const doc = readStage(call)
              if (doc.phase === "lookup") {
                looked.push(call)
                return uses("commit", { deliver: [], historyRefs: [vowId] })
              }
              if (doc.phase !== "narrate") return defaultAnswer(doc)
              narrated.push(text(call))
              return { text: "他复述了那句誓言。" }
            }),
        })

      // Agent lookup wakes up even with zero lore and zero notes once a chapter retires prior turns
      const S = makeStory(true)
      const root = laid(S, bareCard.greetings[0]).node!.id
      vowId = (yield* outcome(S.perform({ kind: "advance", parent: root, input: { text: VOW } }))).id
      const ch2 = laid(S, { text: "次日清晨，雾散了。" }, vowId, { boundary: "chapter" }).node!.id
      looked.length = narrated.length = 0
      const asked = yield* outcome(S.perform({ kind: "advance", parent: ch2, input: { text: "我当初怎么起誓的？" } }))
      assert.equal(looked.length, 1, "agent lookup must wake up for retired history even with 0 lore and 0 notes")
      assert.deepEqual(S.log.nodes.get(asked.id)?.recalledHistory, [vowId])
      assert.match(narrated.at(-1)!, new RegExp(VOW))

      // Direct lookup (no history tools) still skips with 0 calls when 0 lore, 0 notes, and no external tools
      looked.length = narrated.length = 0
      const D = makeStory(false)
      const dRoot = laid(D, bareCard.greetings[0]).node!.id
      const dVow = (yield* outcome(D.perform({ kind: "advance", parent: dRoot, input: { text: VOW } }))).id
      const dCh2 = laid(D, { text: "次日清晨，雾散了。" }, dVow, { boundary: "chapter" }).node!.id
      looked.length = narrated.length = 0
      yield* outcome(D.perform({ kind: "advance", parent: dCh2, input: { text: "我当初怎么起誓的？" } }))
      assert.equal(looked.length, 0, "direct lookup with no history tools should still skip with 0 calls")
    }),
)

it.effect(
  "P1-1: widening the window before reword drops recalledHistory already back in Zone 2, avoiding duplicates",
  () =>
    Effect.gen(function* () {
      let ceiling: number | null = 1200
      const narrated: string[] = []
      let vow = NodeId.make(0)
      const S = makeSession({
        card,
        rows: () => ({}),
        budget: () => windowBudget({ install: { ceiling } }),
        agents: () => resolveAgents({ "builtin:worldkeeper": { packs: { recall: true } } }),
        model: () =>
          fake((call) => {
            const doc = readStage(call)
            if (doc.phase === "lookup") return uses("commit", { deliver: [], historyRefs: [vow] })
            if (doc.phase !== "narrate") return defaultAnswer(doc)
            narrated.push(text(call))
            return { text: SCENE }
          }),
      })
      const root = laid(S, card.greetings[0]).node!.id
      vow = (yield* outcome(S.perform({ kind: "advance", parent: root, input: { text: VOW } }))).id
      const step = (parent: NodeId) =>
        Effect.map(outcome(S.perform({ kind: "advance", parent, input: { text: "继续。" } })), (n) => n.id)
      const head = yield* step(vow).pipe(Effect.flatMap(step), Effect.flatMap(step), Effect.flatMap(step))

      narrated.length = 0
      const asked = yield* outcome(S.perform({ kind: "advance", parent: head, input: { text: "重说誓言。" } }))
      const firstPrompt = narrated.at(-1)!
      assert.equal(firstPrompt.split(VOW).length - 1, 1, "first run includes vow once in <recalled_history>")
      assert.ok(S.log.nodes.get(asked.id)!.recalledHistorySnapshot?.length === 1)

      // Widen window so vow is back in Zone 2 recent transcript, then reword: vow must still appear only ONCE
      ceiling = null
      narrated.length = 0
      yield* outcome(S.perform({ kind: "reword", node: asked.id }))
      const rewordPrompt = narrated.at(-1)!
      assert.equal(rewordPrompt.split(VOW).length - 1, 1, "widened reword must not duplicate vow in Zone 2 and Zone 4")
      assert.doesNotMatch(rewordPrompt, PASSAGE)
    }),
)
