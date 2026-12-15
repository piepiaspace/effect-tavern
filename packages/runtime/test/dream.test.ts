import assert from "node:assert/strict"
import {
  fake,
  fakeDecision,
  fakeText,
  NoModel,
  type FakeCall,
  type FakeReply,
  type Model,
} from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { dreamReference } from "../src/context-engine/dream.ts"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "../src/context-engine/evidence.ts"
import { noteDirectory } from "../src/context-engine/notes-host.ts"
import { makeNoteFold, planUpsert, type NoteDeltaOp } from "../src/context-engine/notes.ts"
import { DREAM, HANDOFF } from "../src/context-engine/prompts.ts"
import type { Policy } from "../src/history.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, outcome, Rejected, type Event, type Events } from "../src/session.ts"
import type { ObjectId } from "../src/storage.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

// one scene past DREAM_AFTER_TOKENS (16000) on its own: 16800 Han characters, about 21000 tokens
const LONG = "雾港的夜里，她数着出口。".repeat(1400)
const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)
const isHandoff = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(HANDOFF)
const said = (call: FakeCall) => call.prompt.map((m) => ({ role: m.role, text: fakeText(m) }))
const keep = (key: string, body: string, turnRefs: readonly number[]) => ({
  notes: [{ key, summary: `about ${key}`, body, turnRefs }],
})
type Calls = Extract<Event, { kind: "call" }>[]

const stage = (
  answer: (call: FakeCall) => unknown,
  model: Partial<Model> = {},
  { card = chat, dreaming }: { card?: Card; dreaming?: () => boolean | null } = {},
) => {
  const asked: FakeCall[] = []
  const reply = (call: FakeCall): FakeReply => {
    asked.push(call)
    if (isDream(call)) {
      const out = answer(call)
      return { text: typeof out === "string" ? out : JSON.stringify(out) }
    }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: LONG } : defaultAnswer(doc, { options: [] })
  }
  const bound: Model = { ...fake(reply), ...model }
  const s = makeSession({ card, rows: () => ({}), model: () => bound, ...(dreaming && { dreaming }) })
  const run = async (events: Events | undefined) => {
    const calls: Calls = []
    await Effect.runPromise(
      Stream.runForEach(events!, (e) =>
        Effect.sync(() => {
          if (e.kind === "call") calls.push(e)
        }),
      ),
    )
    return calls
  }
  const act = async (text: string, parent = s.log.head) =>
    (await Effect.runPromise(outcome(s.act(parent, { text })))).id
  return { s, asked, run, act, dreams: () => asked.filter(isDream) }
}

test("a dream that fails is not tried again at its node, and the next one still reads its turns", async () => {
  const broken = stage(() => "no", { format: "anthropic" })
  const r = broken.s.greet({ text: "Fog." }).node!.id
  // written short, straight into the log, and asked for: the next scene alone then passes the threshold, and both fit
  const one = broken.s.greet({ text: "She counts the exits." }, r).node!.id
  await assert.rejects(broken.run(broken.s.prepareDream(one, true)))
  assert.equal(broken.s.log.nodes.get(one)!.dreamt, undefined)
  assert.equal(broken.s.prepareDream(one), undefined)
  // the next stretch as long is tried, and still reads the turns the failed one did
  const two = await broken.act("On.", one)
  await assert.rejects(broken.run(broken.s.prepareDream(two)))
  assert.match(
    said(broken.dreams().at(-1)!)
      .map((m) => m.text)
      .join("\n"),
    new RegExp(`<turn id="${one}">`),
  )
})

test("a dream starts after enough fresh prose, or when asked; asking twice at one place is refused", async () => {
  const t = stage(() => ({}))
  const root = t.s.greet({ text: "Fog." }).node!.id
  assert.equal(t.s.prepareDream(root), undefined)
  await t.run(t.s.prepareDream(root, true))
  assert.equal(t.s.log.nodes.get(root)!.dreamt, true)
  assert.equal(t.s.log.nodes.get(root)!.noteOps, undefined)
  assert.throws(() => t.s.prepareDream(root, true), Rejected)
  const next = await t.act("Wait.", root)
  await t.run(t.s.prepareDream(next))
  assert.doesNotMatch(
    said(t.dreams().at(-1)!)
      .map((m) => m.text)
      .join("\n"),
    /<turn id="0">|#0 —/,
  )
})

test("a dream lands on its own node under what the player wrote meanwhile, citing only that branch", async () => {
  const held = Promise.withResolvers<void>()
  const t = stage(() => ({
    notes: [
      { key: "人物/林晚", summary: "theirs", body: "dreamt", turnRefs: [1] },
      { key: "地点/雾港", summary: "a port", body: "It floods.", turnRefs: [0, 1] },
      { key: "人物/阿七", summary: "from elsewhere", body: "x", turnRefs: [99] },
    ],
    forget: ["没有"],
  }))
  const root = t.s.greet({ text: "Fog." }).node!.id
  const base = await t.act("Wait.", root)
  const events = t.s.prepareDream(base)!
  const running = Effect.runPromise(
    Stream.runForEach(events, (e) =>
      e.kind === "call"
        ? Effect.promise(async () => {
            held.resolve()
          })
        : Effect.void,
    ),
  )
  const child = t.s.greet({ text: "Later." }, base).node!.id
  t.s.setNote(root, { key: "人物/林晚", summary: "mine", body: "The player's." })
  await held.promise
  await running
  assert.equal(t.s.note(base, "人物/林晚").body, "The player's.")
  // inherited by a turn that was written while it ran
  assert.equal(t.s.note(child, "地点/雾港").body, "It floods.")
  assert.deepEqual(t.s.detail(child).notes.find((n) => n.key === "地点/雾港")!.turnRefs, [0, 1])
  assert.deepEqual(
    t.s
      .detail(child)
      .notes.map((n) => n.key)
      .sort(),
    ["人物/林晚", "地点/雾港"],
  )
})

const turn: Turn = {
  id: NodeId.make(7),
  parent: null,
  input: { text: "go" },
  deliveries: [],
  read: [],
  end: "end",
  reply: [{ type: "text", text: "prose" }],
  patches: [],
  events: [],
  theaters: {},
}
const notesOf = (drafts: readonly (readonly [key: string, body: string])[]) => {
  const bodies = new Map<ObjectId, string>()
  const noteOps = drafts.flatMap(([key, body]): readonly NoteDeltaOp[] => {
    const plan = planUpsert([turn], new Map(), { key, summary: `about ${key}`, body, turnRefs: [7] })
    for (const [h, b] of plan.bodies) bodies.set(h, b)
    return plan.ops
  })
  return { notes: makeNoteFold()([{ ...turn, noteOps }]), bodies }
}

test("the directory names each note and its turns, and groups by first name past 64", () => {
  assert.deepEqual(noteDirectory(new Map()), [])
  assert.deepEqual(
    noteDirectory(
      notesOf([
        ["b", "x"],
        ["a/c", "y"],
      ]).notes,
    ),
    ["a/c — about a/c [turns: #7]", "b — about b [turns: #7]"],
  )
  const many = notesOf([...Array.from({ length: 70 }, (_, i) => [`人物/${100 + i}`, "x"] as const), ["地点/雾港", "y"]])
  const lines = noteDirectory(many.notes)
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^人物\/ — 70 notes: 100, 101, .*, \+58$/)
  assert.equal(lines[1], "地点/雾港 — about 地点/雾港 [turns: #7]")
})

test("lookup is told the notes; host.notes reads them within the budget", async () => {
  const asked: FakeCall[] = []
  const s = makeSession({
    card: {
      ...chat,
      lore: [
        {
          id: "gate",
          title: "West gate",
          layers: ["The west gate is closed."],
          unlock: { all: [] },
          offer: { any: [] },
        },
      ],
    },
    rows: () => ({}),
    model: () =>
      fake((call) => {
        asked.push(call)
        const doc = readStage(call)
        return doc.phase === "narrate" ? { text: LONG } : defaultAnswer(doc, { options: [] })
      }),
  })
  const root = s.greet({ text: "Fog." }).node!.id
  s.setNote(root, { key: "人物/林晚", summary: "guarded", body: "She counts exits." })
  await Effect.runPromise(outcome(s.act(root, { text: "Wait." })))
  const lookup = asked.filter((c) => readStage(c).phase === "lookup")
  assert.equal(lookup.length, 1)
  assert.match(
    said(lookup[0])
      .map((m) => m.text)
      .join("\n"),
    /<notes>\n人物\/林晚 — guarded \[turns: #0\]\n<\/notes>/,
  )

  const { notes, bodies } = notesOf([
    ["人物/林晚", "She hides the ledger."],
    ["地点/雾港", "😀".repeat(20_000)],
    ["地点/塔", '"'.repeat(40_000)],
  ])
  const { tools } = createOffstageHost({
    anchorNodeId: turn.id,
    anchorPath: [turn],
    evidence: {
      searchHistory: () => assert.fail(),
      readHistoryWindow: () => assert.fail(),
      readNoteBodies: (hashes) => new Map(hashes.map((h) => [h, bodies.get(h)!])),
    },
    notes,
    state: {},
    derived: {},
  })
  const call = (name: string, ...args: unknown[]) => {
    const tool = tools[name] as (args: readonly unknown[]) => unknown
    return tool(args)
  }
  const keys = (r: unknown) => (r as { notes: { key: string }[] }).notes.map((n) => n.key)
  assert.deepEqual(keys(call("notes.list", "地点")), ["地点/雾港", "地点/塔"])
  assert.deepEqual(keys(call("notes.search", "LEDGER 林晚")), ["人物/林晚"])
  const read = call("notes.read", ["地点/雾港", "人物/林晚", "地点/塔"]) as { body: string; truncated?: boolean }[]
  assert.deepEqual(
    read.map((n) => !!n.truncated),
    [true, false, true],
  )
  assert.ok(utf8Bytes(JSON.stringify(read)) <= MAX_EVIDENCE_BYTES)
  assert.throws(() => call("notes.read", ["无"]), /no note "无"/)
  assert.throws(() => call("notes.search", 3), TypeError)
})

test("a dream committing first does not drop concurrent motifs on the same node", async () => {
  const bound: Model = fake((call) => {
    const doc = readStage(call)
    if (Object.keys(doc.schemas ?? {}).includes("motifs"))
      return { text: JSON.stringify({ motifs: ["The bell tower at dusk."] }) }
    if (isDream(call) || doc.phase === "direct")
      return { text: JSON.stringify(keep("人物/林晚", "She counts exits.", [1])) }
    if (doc.phase === "narrate") return { text: LONG }
    return defaultAnswer(doc, { options: [] })
  })
  // Motifs need three recent scenes and, with no polish draft to compare, a decision model.
  const s = makeSession({ card: chat, rows: () => ({}), model: () => bound, decision: () => fakeDecision(() => ({})) })
  let base = s.greet({ text: "Fog." }).node!.id
  for (const text of ["Wait.", "Listen.", "Look."]) base = (await Effect.runPromise(outcome(s.act(base, { text })))).id

  let dreamed = false
  await Effect.runPromise(
    Stream.runForEach(
      s.prepareMotifs(base, () => true)!,
      (e) =>
        e.kind === "call" && !dreamed
          ? Effect.promise(async () => {
              dreamed = true
              await Effect.runPromise(Stream.runDrain(s.prepareDream(base)!))
              assert.equal(s.note(base, "人物/林晚").body, "She counts exits.")
              assert.equal(s.log.nodes.get(base)!.dreamt, true)
              assert.ok((s.log.nodes.get(base)!.stageRevision ?? 0) >= 1)
            })
          : Effect.void,
    ),
  )
  assert.equal(dreamed, true)
  assert.deepEqual(s.log.nodes.get(base)!.motifs, ["The bell tower at dusk."])
  assert.equal(s.note(base, "人物/林晚").body, "She counts exits.")
})

test("dreamReference prioritizes older notes mentioned in fresh turns ahead of unrelated newer notes", () => {
  const pad = "x".repeat(12_000)
  const { notes, bodies } = notesOf([
    ["人物/林晚", `old core body ${pad}`],
    ["地点/雾港", `old summary body ${pad}`],
    ["杂项/一", pad],
    ["杂项/二", pad],
    ["杂项/三", pad],
  ])
  // Give 地点/雾港 a summary token that appears in the fresh turn
  const adjusted = new Map(notes)
  adjusted.set("地点/雾港", { ...adjusted.get("地点/雾港")!, summary: "铁钥匙藏在灯塔下" })
  const fresh: Turn = {
    ...turn,
    input: { text: "我问林晚铁钥匙藏在灯塔下是不是真的。" },
    reply: [{ type: "text", text: "她没有回答。" }],
  }
  const { open, blocks } = dreamReference([fresh], adjusted, (hs) => new Map(hs.map((h) => [h, bodies.get(h)!])))
  assert.ok(open.has("人物/林晚"), "key-matched older note stays open")
  assert.ok(open.has("地点/雾港"), "summary-matched older note stays open")
  assert.ok(open.size < adjusted.size, "budget still caps total bodies")
  assert.match(blocks.at(-1)!, /<turn id="7">\nPlayer's line: 我问林晚/, "fresh turns are always sent in full")
})

test("a chapter boundary triggers automatic dreaming under the token threshold; the dream asks direct alone, narrate or not", async () => {
  const directModel: Model = fake((call) => {
    if (isDream(call)) return { text: JSON.stringify(keep("章节/第一幕", "Act one closed.", [1])) }
    const doc = readStage(call)
    return defaultAnswer(doc, { options: [] })
  })
  const narrateModel: Model = fake((call) => {
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: "Short boundary scene." } : defaultAnswer(doc, { options: [] })
  })
  const card: Card = {
    ...chat,
    passages: [{ when: { all: [] }, boundary: true, note: "Act two." }],
  }
  let dropNarrate = false
  const s = makeSession({
    card,
    rows: () => ({}),
    model: (phase) => {
      if (phase === "narrate") {
        if (dropNarrate) throw new NoModel({})
        return narrateModel
      }
      return directModel
    },
  })
  const root = s.greet({ text: "Short opening." }).node!.id
  const endOfAct = (await Effect.runPromise(outcome(s.act(root, { text: "Cross the gate." })))).id
  assert.equal(s.log.nodes.get(endOfAct)!.boundary, true)

  dropNarrate = true
  const events = s.prepareDream(endOfAct)
  assert.ok(events, "boundary node triggers automatic dream below the token threshold")
  const calls: Calls = []
  await Effect.runPromise(
    Stream.runForEach(events, (e) =>
      Effect.sync(() => {
        if (e.kind === "call") calls.push(e)
      }),
    ),
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].fault, undefined, "a dream never asks narrate, so a missing one records no fault")
  assert.equal(s.note(endOfAct, "章节/第一幕").body, "Act one closed.")
  assert.equal(s.prepareDream(endOfAct), undefined, "already dreamt boundary does not re-trigger")
})

test("amending base or an ancestor while prepareDream is in flight aborts stale commit and allows retry", async () => {
  for (const target of ["base", "ancestor"] as const) {
    let amendInFlight: (() => void) | undefined
    const bound: Model = {
      ...fake((call): FakeReply => {
        const last = fakeText(call.prompt.at(-1)!)
        if (last.includes(DREAM)) {
          amendInFlight?.()
          amendInFlight = undefined
          return { text: JSON.stringify(keep("人物/林晚", "Dream body.", [1])) }
        }
        const doc = readStage(call)
        return doc.phase === "narrate" ? { text: LONG } : defaultAnswer(doc, { options: [] })
      }),
      format: "anthropic",
    }
    const s = makeSession({
      card: chat,
      rows: () => ({}),
      model: () => bound,
      policy: { lowTarget: 950, prewarm: 850, swapCeiling: 1600, keep: 4 },
    })
    const root = s.greet({ text: "Fog." }).node!.id
    const base = (await Effect.runPromise(outcome(s.act(root, { text: "Wait." })))).id

    let amended = false
    amendInFlight = () => {
      amended = true
      assert.equal(s.log.nodes.get(base)!.dreamt, undefined)
      s.setField(target === "base" ? base : root, [{ op: "replace", path: "/hp", value: 42 }])
    }
    const events = s.prepareDream(base)!
    assert.ok(events)
    await Effect.runPromise(Stream.runDrain(events))
    assert.equal(amended, true)
    const afterStale = s.log.nodes.get(base)!
    assert.equal(afterStale.dreamt, undefined, `${target}: stale dream must not set dreamt`)
    assert.equal(afterStale.noteOps, undefined, `${target}: stale dream must not write noteOps`)

    // Because base was removed from story.tried on stale abort, prepareDream(base) can run again on the updated scene.
    const retry = s.prepareDream(base)
    assert.ok(retry, `${target}: updated scene at base must be eligible to dream again`)
    await Effect.runPromise(Stream.runDrain(retry))
    assert.equal(s.log.nodes.get(base)!.dreamt, true)
    assert.equal(s.note(base, "人物/林晚").body, "Dream body.")
    assert.equal(s.log.nodes.get(base)!.handoff, undefined, `${target}: a dream never writes the handoff`)
  }
})

test("concurrent motifs and setNote on another key do not invalidate an in-flight prepareDream", async () => {
  const dreamStarted = Promise.withResolvers<void>()
  const bound: Model = {
    ...fake((call): FakeReply => {
      const last = fakeText(call.prompt.at(-1)!)
      if (last.includes(DREAM)) {
        dreamStarted.resolve()
        return {
          delay: 30,
          text: JSON.stringify(keep("人物/林晚", "Dreamt note.", [1])),
        }
      }
      const doc = readStage(call)
      if (doc.phase === "narrate") return { text: LONG }
      if (doc.phase === "direct") return { text: JSON.stringify({ motifs: ["The bell tower at dusk."] }) }
      return defaultAnswer(doc, { options: [] })
    }),
    format: "anthropic",
  }
  // Motifs need three recent scenes and, with no polish draft to compare, a decision model.
  const s = makeSession({
    card: chat,
    rows: () => ({}),
    model: () => bound,
    decision: () => fakeDecision(() => ({})),
    policy: { lowTarget: 950, prewarm: 850, swapCeiling: 1600, keep: 4 },
  })
  let base = s.greet({ text: "Fog." }).node!.id
  for (const text of ["Wait.", "Listen.", "Look."]) base = (await Effect.runPromise(outcome(s.act(base, { text })))).id

  const dreamEvents = s.prepareDream(base)!
  assert.ok(dreamEvents)
  const dreaming = Effect.runPromise(Stream.runDrain(dreamEvents))
  await dreamStarted.promise
  // Both prepareMotifs (which writes motifs + bumps stageRevision) and setNote (another key)
  // commit while prepareDream is still in flight.
  await Effect.runPromise(Stream.runDrain(s.prepareMotifs(base, () => true)!))
  s.setNote(base, { key: "地点/雾港", summary: "player note", body: "Player wrote this." })
  assert.equal(s.log.nodes.get(base)!.dreamt, undefined, "prepareDream should still be in flight")
  assert.deepEqual(s.log.nodes.get(base)!.motifs, ["The bell tower at dusk."])
  assert.ok((s.log.nodes.get(base)!.stageRevision ?? 0) >= 1)

  await dreaming
  const committed = s.log.nodes.get(base)!
  assert.equal(committed.dreamt, true)
  assert.deepEqual(committed.motifs, ["The bell tower at dusk."])
  assert.equal(s.note(base, "人物/林晚").body, "Dreamt note.")
  assert.equal(s.note(base, "地点/雾港").body, "Player wrote this.")
})

const SHORT = "The harbour mist thickens around the stone pier. ".repeat(6)
// chat's standing head (~660 tokens) and ~85 a turn: three turns pass 850, short of a dream's 16000 fresh tokens
const SMALL: Policy = { lowTarget: 950, prewarm: 850, swapCeiling: 1600, keep: 4 }
const quiet = (card: Card, handoff: (call: FakeCall) => string, dreaming?: () => boolean | null) => {
  const asked: FakeCall[] = []
  const bound: Model = {
    ...fake((call): FakeReply => {
      asked.push(call)
      if (isHandoff(call)) return { text: handoff(call) }
      if (isDream(call)) return { text: JSON.stringify(keep("人物/林晚", "She counts exits.", [1])) }
      const doc = readStage(call)
      return doc.phase === "narrate" ? { text: SHORT } : defaultAnswer(doc, { options: [] })
    }),
    format: "anthropic",
  }
  const s = makeSession({ card, rows: () => ({}), model: () => bound, policy: SMALL, ...(dreaming && { dreaming }) })
  return { s, asked }
}
const drain = async (events: Events | undefined) => {
  const calls: Calls = []
  await Effect.runPromise(
    Stream.runForEach(events!, (e) =>
      Effect.sync(() => {
        if (e.kind === "call") calls.push(e)
      }),
    ),
  )
  return calls
}

test("a card that does not dream starts no dream on its own, and an asked dream still runs", async () => {
  const t = stage(
    () => keep("人物/林晚", "She counts exits.", [1]),
    {},
    { card: { ...chat, memory: { dreaming: false } } },
  )
  const root = t.s.greet({ text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  assert.equal(t.s.prepareDream(first), undefined, "past the threshold, the card's switch keeps it asleep")
  await t.run(t.s.prepareDream(first, true))
  assert.equal(t.s.log.nodes.get(first)!.dreamt, true)
  assert.equal(t.s.note(first, "人物/林晚").body, "She counts exits.")
})

test("the story's own switch stands over its card's; null follows the card", async () => {
  const off: Card = { ...chat, memory: { dreaming: false } }
  for (const [card, dreaming, dreams] of [
    [chat, () => false, false],
    [off, () => true, true],
    [off, () => null, false],
    [chat, () => null, true],
    [chat, undefined, true],
  ] as const) {
    const t = stage(() => ({}), {}, { card, ...(dreaming && { dreaming }) })
    const root = t.s.greet({ text: "Fog." }).node!.id
    const first = await t.act("Wait.", root)
    assert.equal(!!t.s.prepareDream(first), dreams, `card ${card.memory?.dreaming}, story ${dreaming?.()}`)
  }
  // read on every trigger: a switch flipped between turns is in force at the next one
  let on: boolean | null = false
  const t = stage(() => ({}), {}, { dreaming: () => on })
  const root = t.s.greet({ text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  assert.equal(t.s.prepareDream(first), undefined)
  on = null
  assert.ok(t.s.prepareDream(first))
})

test("a handoff is kept at the prewarm mark whether or not the story dreams, on its own node, once", async () => {
  for (const dreaming of [() => false, () => true] as const) {
    const t = quiet(chat, () => JSON.stringify({ handoff: "They wait by the pier." }), dreaming)
    const n0 = t.s.greet({ text: SHORT }).node!.id
    const n1 = (await Effect.runPromise(outcome(t.s.act(n0, { text: "Walk." })))).id
    assert.equal(t.s.prepareHandoff(n1), undefined, "short of the prewarm mark")
    const n2 = (await Effect.runPromise(outcome(t.s.act(n1, { text: "Listen." })))).id
    assert.equal(t.s.prepareDream(n2), undefined, "far short of a dream's threshold")
    const calls = await drain(t.s.prepareHandoff(n2))
    assert.deepEqual(
      calls.map((c) => [c.phase, c.task, c.cache, !!c.fault]),
      [["direct", "handoff", "off", false]],
    )
    const [ask] = t.asked.filter(isHandoff)
    const text = ask.prompt.map(fakeText).join("\n")
    for (const id of [n0, n1, n2]) assert.match(text, new RegExp(`<turn id="${id}">`), "the window's turns, in full")
    assert.doesNotMatch(text, /<\/story_summary>/, "no earlier handoff to carry")
    const node = t.s.log.nodes.get(n2)!
    assert.equal(node.handoff, "They wait by the pier.")
    assert.equal(node.dreamt, undefined, "a handoff is not a dream")
    assert.equal(node.noteOps, undefined)
    assert.equal(t.s.prepareHandoff(n2), undefined, "tried at this node")
  }
})

test("a failed handoff is not tried again at its node; a stale one writes nothing and may be tried again", async () => {
  const broken = quiet(chat, () => "no")
  const b0 = broken.s.greet({ text: SHORT }).node!.id
  const b1 = (await Effect.runPromise(outcome(broken.s.act(b0, { text: "Walk." })))).id
  const b2 = (await Effect.runPromise(outcome(broken.s.act(b1, { text: "Listen." })))).id
  await assert.rejects(drain(broken.s.prepareHandoff(b2)))
  assert.equal(broken.s.log.nodes.get(b2)!.handoff, undefined)
  assert.equal(broken.s.prepareHandoff(b2), undefined, "a failure is not retried every turn")
  const empty = quiet(chat, () => JSON.stringify({ handoff: "  " }))
  const e0 = empty.s.greet({ text: SHORT }).node!.id
  const e1 = (await Effect.runPromise(outcome(empty.s.act(e0, { text: "Walk." })))).id
  const e2 = (await Effect.runPromise(outcome(empty.s.act(e1, { text: "Listen." })))).id
  await assert.rejects(drain(empty.s.prepareHandoff(e2)), /came back empty/)

  for (const target of ["base", "ancestor"] as const) {
    let amend: (() => void) | undefined
    const t = quiet(chat, () => {
      amend?.()
      amend = undefined
      return JSON.stringify({ handoff: "Kept." })
    })
    const n0 = t.s.greet({ text: SHORT }).node!.id
    const n1 = (await Effect.runPromise(outcome(t.s.act(n0, { text: "Walk." })))).id
    const n2 = (await Effect.runPromise(outcome(t.s.act(n1, { text: "Listen." })))).id
    amend = () => t.s.setField(target === "base" ? n2 : n0, [{ op: "replace", path: "/hp", value: 42 }])
    await drain(t.s.prepareHandoff(n2))
    assert.equal(t.s.log.nodes.get(n2)!.handoff, undefined, `${target}: a stale handoff writes nothing`)
    const retry = t.s.prepareHandoff(n2)
    assert.ok(retry, `${target}: the scene as it now stands gets its own`)
    await drain(retry)
    assert.equal(t.s.log.nodes.get(n2)!.handoff, "Kept.")
  }
})
