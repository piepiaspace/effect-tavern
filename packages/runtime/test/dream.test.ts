import { committed as wrote, laid } from "../support/perform.ts"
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
import { Effect, Fiber, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import type { PipelinePolicy } from "../src/plan.ts"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { dreamReference, noteBodies, planDream } from "../src/context-engine/dream.ts"
import { MAX_EVIDENCE_BYTES, utf8Bytes } from "../src/context-engine/evidence.ts"
import { noteDirectory } from "../src/context-engine/notes-host.ts"
import { makeNoteFold, MAX_NOTE_BODY_BYTES, planUpsert, type NoteDeltaOp } from "../src/context-engine/notes.ts"
import {
  DREAM,
  DREAM_CODE,
  DREAM_HOST_TS_DECLARATION,
  DREAM_PICK,
  HANDOFF,
  HOST_TS_DECLARATION,
} from "../src/context-engine/prompts.ts"
import type { WindowBudgetPolicy } from "../src/budget.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, outcome, Rejected, type Event, type Events } from "../src/session.ts"
import { hashUtf8, type ObjectId } from "../src/storage.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"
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
  { card = chat, storyPolicy }: { card?: Card; storyPolicy?: () => PipelinePolicy | undefined } = {},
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
  const s = makeSession({ card, rows: () => ({}), model: () => bound, ...(storyPolicy && { storyPolicy }) })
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
    (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: parent, input: { text } })))).id
  return { s, asked, run, act, dreams: () => asked.filter(isDream) }
}

test("a dream that fails is not tried again at its node, and the next one still reads its turns", async () => {
  const broken = stage(() => "no", { format: "anthropic" })
  const r = laid(broken.s, { text: "Fog." }).node!.id
  // written short, straight into the log, and asked for: the next scene alone then passes the threshold, and both fit
  const one = laid(broken.s, { text: "She counts the exits." }, r).node!.id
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
  const root = laid(t.s, { text: "Fog." }).node!.id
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

test("a dream lands on its own node under what the player wrote meanwhile, and refuses invalid partial commits", async () => {
  const held = Promise.withResolvers<void>()
  const t = stage(() => ({
    notes: [
      { key: "人物/林晚", summary: "theirs", body: "dreamt", turnRefs: [1] },
      { key: "地点/雾港", summary: "a port", body: "It floods.", turnRefs: [0, 1] },
    ],
  }))
  const root = laid(t.s, { text: "Fog." }).node!.id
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
  const child = laid(t.s, { text: "Later." }, base).node!.id
  wrote(t.s.perform({ kind: "setNote", node: root, key: "人物/林晚", summary: "mine", body: "The player's." }))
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
  // Partially-invalid commit (off-branch turnRef or missing forget key) fails validation cleanly instead of marking dreamt
  const bad = stage(() => ({
    notes: [
      { key: "地点/雾港", summary: "a port", body: "It floods.", turnRefs: [0, 1] },
      { key: "人物/阿七", summary: "from elsewhere", body: "x", turnRefs: [99] },
    ],
    forget: ["没有"],
  }))
  const badRoot = laid(bad.s, { text: "Fog." }).node!.id
  const badBase = await bad.act("Wait.", badRoot)
  await assert.rejects(bad.run(bad.s.prepareDream(badBase, true)), /not on this branch|no such note/)
  assert.equal(bad.s.log.nodes.get(badBase)!.dreamt, undefined)
})

const turn: Turn = {
  id: NodeId.make(7),
  parent: null,
  input: { text: "go" },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: "prose" }],
  theaters: {},
}
/** Notes as a library holds them, also ones longer than `MAX_NOTE_BODY_BYTES` (kept before the cap). */
const notesOf = (drafts: readonly (readonly [key: string, body: string])[]) => {
  const bodies = new Map<ObjectId, string>()
  const noteOps = drafts.map(([key, body]): NoteDeltaOp => {
    const bodyHash = hashUtf8(body)
    bodies.set(bodyHash, body)
    return {
      op: "upsert",
      note: { key, summary: `about ${key}`, bodyHash, turnRefs: [turn.id], updatedAtTurn: turn.id },
    }
  })
  return { notes: makeNoteFold()([{ ...turn, noteOps }]), bodies }
}

test("a note's body is at most 16 KiB, so one read of it is always whole", () => {
  const draft = (body: string) => ({ key: "人物/林晚", summary: "s", body, turnRefs: [turn.id] })
  assert.equal(planUpsert([turn], new Map(), draft("林".repeat(MAX_NOTE_BODY_BYTES / 3))).ops.length, 1)
  assert.throws(
    () => planUpsert([turn], new Map(), draft("林".repeat(MAX_NOTE_BODY_BYTES / 3 + 1))),
    /longer than 16 KiB/,
  )
})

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
  const root = laid(s, { text: "Fog." }).node!.id
  wrote(s.perform({ kind: "setNote", node: root, key: "人物/林晚", summary: "guarded", body: "She counts exits." }))
  // Before a swap or boundary, #0 is still in the active window so the note is not dormant.
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "Wait." } })))
  assert.equal(asked.filter((c) => readStage(c).phase === "lookup").length, 1)
  assert.doesNotMatch(
    said(asked.filter((c) => readStage(c).phase === "lookup")[0])
      .map((m) => m.text)
      .join("\n"),
    /<notes>\n/,
  )
  // After a chapter boundary, #0 is outside the active window so the note is dormant and shown in <notes>.
  const ch2 = laid(s, { text: "Chapter two." }, root, { boundary: true }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "Ask about exits." } })))
  const lookup = asked.filter((c) => readStage(c).phase === "lookup")
  assert.equal(lookup.length, 2)
  assert.match(
    said(lookup[1])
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
    if (doc.phase === "narrate") return { text: LONG.slice(0, 6000) }
    return defaultAnswer(doc, { options: [] })
  })
  // Motifs need three recent scenes and, with no polish draft to compare, a decision model.
  const s = makeSession({ card: chat, rows: () => ({}), model: () => bound, decision: () => fakeDecision(() => ({})) })
  let base = laid(s, { text: "Fog." }).node!.id
  for (const text of ["Wait.", "Listen.", "Look."])
    base = (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: base, input: { text } })))).id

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
  const root = laid(s, { text: "Short opening." }).node!.id
  const endOfAct = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "Cross the gate." } })))
  ).id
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
      policy: { ceiling: 1600, prewarm: 850, keep: 4, stride: 1 },
    })
    const root = laid(s, { text: "Fog." }).node!.id
    const base = (
      await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "Wait." } })))
    ).id

    let amended = false
    amendInFlight = () => {
      amended = true
      assert.equal(s.log.nodes.get(base)!.dreamt, undefined)
      wrote(
        s.perform({
          kind: "setField",
          node: target === "base" ? base : root,
          patches: [{ op: "replace", path: "/hp", value: 42 }],
        }),
      )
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
      if (doc.phase === "narrate") return { text: LONG.slice(0, 6000) }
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
    policy: { ceiling: 1600, prewarm: 850, keep: 4, stride: 1 },
  })
  let base = laid(s, { text: "Fog." }).node!.id
  for (const text of ["Wait.", "Listen.", "Look."])
    base = (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: base, input: { text } })))).id

  const dreamEvents = s.prepareDream(base)!
  assert.ok(dreamEvents)
  const dreaming = Effect.runPromise(Stream.runDrain(dreamEvents))
  await dreamStarted.promise
  // Both prepareMotifs (which writes motifs + bumps stageRevision) and setNote (another key)
  // commit while prepareDream is still in flight.
  await Effect.runPromise(Stream.runDrain(s.prepareMotifs(base, () => true)!))
  wrote(
    s.perform({ kind: "setNote", node: base, key: "地点/雾港", summary: "player note", body: "Player wrote this." }),
  )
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
const SMALL: WindowBudgetPolicy = { ceiling: 1600, prewarm: 850, keep: 4, stride: 1 }
const quiet = (card: Card, handoff: (call: FakeCall) => string, storyPolicy?: () => PipelinePolicy | undefined) => {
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
  const s = makeSession({
    card,
    rows: () => ({}),
    model: () => bound,
    policy: SMALL,
    ...(storyPolicy && { storyPolicy }),
  })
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
    { card: { ...chat, pipeline: { dream: false } } },
  )
  const root = laid(t.s, { text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  assert.equal(t.s.prepareDream(first), undefined, "past the threshold, the card's pipeline keeps it asleep")
  await t.run(t.s.prepareDream(first, true))
  assert.equal(t.s.log.nodes.get(first)!.dreamt, true)
  assert.equal(t.s.note(first, "人物/林晚").body, "She counts exits.")
})

test("the story's policy stands over its card's pipeline; a stage it leaves out follows the card", async () => {
  const off: Card = { ...chat, pipeline: { dream: false } }
  const quietStage: Card = { ...chat, pipeline: { offstage: false } }
  for (const [card, story, dreams] of [
    [chat, { dream: false }, false],
    [off, { dream: true }, true],
    [off, { record: false }, false],
    [chat, {}, true],
    [chat, undefined, true],
    // a closed offstage closes dream with it, at either layer
    [chat, { offstage: false }, false],
    [quietStage, { dream: true }, false],
    [quietStage, { offstage: true }, true],
  ] as const) {
    const t = stage(() => ({}), {}, { card, ...(story && { storyPolicy: () => story }) })
    const root = laid(t.s, { text: "Fog." }).node!.id
    const first = await t.act("Wait.", root)
    assert.equal(!!t.s.prepareDream(first), dreams, JSON.stringify([card.pipeline, story]))
    assert.equal(t.s.planAt(first).dream, dreams)
  }
  // read on every trigger: a policy changed between turns is in force at the next one
  let policy: PipelinePolicy | undefined = { dream: false }
  const t = stage(() => ({}), {}, { storyPolicy: () => policy })
  const root = laid(t.s, { text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  assert.equal(t.s.prepareDream(first), undefined)
  policy = undefined
  assert.ok(t.s.prepareDream(first))
})

test("a dream closed while it runs writes nothing, and the node may dream again once it is open", async () => {
  let policy: PipelinePolicy | undefined = undefined
  const t = stage(
    () => {
      policy = { dream: false }
      return keep("人物/林晚", "She counts exits.", [1])
    },
    {},
    { storyPolicy: () => policy },
  )
  const root = laid(t.s, { text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  await t.run(t.s.prepareDream(first))
  assert.equal(t.dreams().length, 1)
  assert.equal(t.s.log.nodes.get(first)!.dreamt, undefined)
  assert.equal(t.s.log.nodes.get(first)!.noteOps, undefined)
  policy = undefined
  assert.ok(t.s.prepareDream(first), "not counted as tried")
})

test("an interrupted dream is not counted as tried", async () => {
  let asked!: () => void
  const dreaming = new Promise<void>((f) => (asked = f))
  const bound = fake((call): FakeReply => {
    if (isDream(call)) {
      asked()
      return { text: JSON.stringify(keep("人物/林晚", "She counts exits.", [1])), delay: 2000 }
    }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: LONG } : defaultAnswer(doc, { options: [] })
  })
  const s = makeSession({ card: chat, rows: () => ({}), model: () => bound })
  const root = laid(s, { text: "Fog." }).node!.id
  const first = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "Wait." } })))
  ).id
  const fiber = Effect.runFork(Stream.runDrain(s.prepareDream(first)!))
  await dreaming
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(s.log.nodes.get(first)!.dreamt, undefined)
  assert.ok(s.prepareDream(first), "the next turn's check starts it again")
})

test("a dream is told what the state already holds", async () => {
  const t = stage(() => ({}))
  const root = laid(t.s, { text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  wrote(t.s.perform({ kind: "setField", node: first, patches: [{ op: "replace", path: "/hp", value: 42 }] }))
  await t.run(t.s.prepareDream(first, true))
  assert.match(asText(t.dreams()[0]), /<state>[\s\S]*42[\s\S]*<\/state>/)
})

test("a handoff is kept at the prewarm mark whether or not the story dreams, on its own node, once", async () => {
  for (const dream of [false, true]) {
    const t = quiet(
      chat,
      () => JSON.stringify({ handoff: "They wait by the pier." }),
      () => ({ dream }),
    )
    const n0 = laid(t.s, { text: SHORT }).node!.id
    const n1 = (
      await Effect.runPromise(outcome(t.s.perform({ kind: "advance", parent: n0, input: { text: "Walk." } })))
    ).id
    assert.equal(t.s.prepareHandoff(n1), undefined, "short of the prewarm mark")
    const n2 = (
      await Effect.runPromise(outcome(t.s.perform({ kind: "advance", parent: n1, input: { text: "Listen." } })))
    ).id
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
  const b0 = laid(broken.s, { text: SHORT }).node!.id
  const b1 = (
    await Effect.runPromise(outcome(broken.s.perform({ kind: "advance", parent: b0, input: { text: "Walk." } })))
  ).id
  const b2 = (
    await Effect.runPromise(outcome(broken.s.perform({ kind: "advance", parent: b1, input: { text: "Listen." } })))
  ).id
  await assert.rejects(drain(broken.s.prepareHandoff(b2)))
  assert.equal(broken.s.log.nodes.get(b2)!.handoff, undefined)
  assert.equal(broken.s.prepareHandoff(b2), undefined, "a failure is not retried every turn")
  const empty = quiet(chat, () => JSON.stringify({ handoff: "  " }))
  const e0 = laid(empty.s, { text: SHORT }).node!.id
  const e1 = (
    await Effect.runPromise(outcome(empty.s.perform({ kind: "advance", parent: e0, input: { text: "Walk." } })))
  ).id
  const e2 = (
    await Effect.runPromise(outcome(empty.s.perform({ kind: "advance", parent: e1, input: { text: "Listen." } })))
  ).id
  await assert.rejects(drain(empty.s.prepareHandoff(e2)), /came back empty/)

  for (const target of ["base", "ancestor"] as const) {
    let amend: (() => void) | undefined
    const t = quiet(chat, () => {
      amend?.()
      amend = undefined
      return JSON.stringify({ handoff: "Kept." })
    })
    const n0 = laid(t.s, { text: SHORT }).node!.id
    const n1 = (
      await Effect.runPromise(outcome(t.s.perform({ kind: "advance", parent: n0, input: { text: "Walk." } })))
    ).id
    const n2 = (
      await Effect.runPromise(outcome(t.s.perform({ kind: "advance", parent: n1, input: { text: "Listen." } })))
    ).id
    amend = () =>
      wrote(
        t.s.perform({
          kind: "setField",
          node: target === "base" ? n2 : n0,
          patches: [{ op: "replace", path: "/hp", value: 42 }],
        }),
      )
    await drain(t.s.prepareHandoff(n2))
    assert.equal(t.s.log.nodes.get(n2)!.handoff, undefined, `${target}: a stale handoff writes nothing`)
    const retry = t.s.prepareHandoff(n2)
    assert.ok(retry, `${target}: the scene as it now stands gets its own`)
    await drain(retry)
    assert.equal(t.s.log.nodes.get(n2)!.handoff, "Kept.")
  }
})

test("noteBodies keeps the asked order, skips what does not fit or does not exist, and shows only what it gave", () => {
  const { notes, bodies } = notesOf([
    ["人物/林晚", "x".repeat(20_000)],
    ["地点/雾港", "y".repeat(20_000)],
    ["人物/阿七", "He rows."],
  ])
  const read = (hs: readonly ObjectId[]) => new Map(hs.map((h) => [h, bodies.get(h)!]))
  const got = noteBodies([" 地点 / 雾港 ", "无", "人物/林晚", "人物/阿七", "地点/雾港"], notes, read)
  assert.deepEqual([...got.shown], ["地点/雾港", "人物/阿七"])
  assert.match(
    got.block!,
    /^<note_bodies>\n<note key="地点\/雾港">\ny+\n<\/note>\n\n<note key="人物\/阿七">\nHe rows\.\n<\/note>/,
  )
  assert.doesNotMatch(got.block!, /人物\/林晚|x{10}/)
  assert.ok(utf8Bytes(got.block!) <= MAX_EVIDENCE_BYTES + 64)
  const none = noteBodies(["无"], notes, read)
  assert.equal(none.block, undefined)
  assert.equal(none.shown.size, 0)
})

test("a dream rewrites only the notes it read; a new note and a forget need no reading", () => {
  const { notes } = notesOf([
    ["人物/林晚", "She counts exits."],
    ["地点/雾港", "It floods."],
  ])
  const draft = (key: string) => ({ notes: [{ key, summary: "s", body: "rewritten", turnRefs: [7] }] })
  const plan = (out: Parameters<typeof planDream>[2]) =>
    planDream([turn], { before: notes, now: notes, read: new Set(["人物/林晚"]) }, out)
  const unread = plan(draft("地点/雾港"))
  assert.deepEqual(unread.ops, [])
  assert.deepEqual(unread.refused, ['"地点/雾港": rewritten without reading it whole first'])
  const readOne = plan(draft(" 人物 / 林晚 "))
  assert.deepEqual(readOne.refused, [])
  assert.equal(readOne.ops.length, 1)
  const fresh = plan(draft("人物/阿七"))
  assert.deepEqual(fresh.refused, [])
  assert.equal(fresh.ops.length, 1)
  const forget = plan({ forget: ["地点/雾港"] })
  assert.deepEqual(forget.refused, [])
  assert.equal(forget.ops.length, 1)
})

test("host.notes.read records the notes it gave back whole, never a cut one", () => {
  const { notes, bodies } = notesOf([
    ["人物/林晚", "She hides the ledger."],
    ["地点/雾港", "😀".repeat(20_000)],
  ])
  const readNotes = new Set<string>()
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
    readNotes,
  })
  const read = (keys: string[]) => (tools["notes.read"] as (a: readonly unknown[]) => { truncated?: boolean }[])([keys])
  assert.deepEqual(
    read(["地点/雾港", "人物/林晚"]).map((n) => !!n.truncated),
    [true, false],
  )
  assert.deepEqual([...readNotes], ["人物/林晚"])
  ;(tools["notes.list"] as (a: readonly unknown[]) => unknown)([])
  assert.deepEqual([...readNotes], ["人物/林晚"], "listing reads no body")
})

test("the full host declaration keeps all five namespaces in order; a dream's names only state, history and notes", () => {
  const at = (s: string, re: RegExp) => s.search(re)
  const order = [
    /namespace state \{/,
    /namespace lore \{/,
    /namespace history \{/,
    /namespace notes \{/,
    /function decide\(/,
  ]
  const where = order.map((re) => at(HOST_TS_DECLARATION, re))
  assert.ok(where.every((i) => i > 0))
  assert.deepEqual(
    where,
    [...where].sort((x, y) => x - y),
  )
  assert.match(HOST_TS_DECLARATION, /^declare namespace host \{\n[\s\S]*\n\}$/)
  assert.match(DREAM_HOST_TS_DECLARATION, /^declare namespace host \{\n[\s\S]*\n\}$/)
  const dream = [/namespace state \{/, /namespace history \{/, /namespace notes \{/].map((re) =>
    at(DREAM_HOST_TS_DECLARATION, re),
  )
  assert.ok(dream.every((i) => i > 0))
  assert.deepEqual(
    dream,
    [...dream].sort((x, y) => x - y),
  )
  assert.doesNotMatch(DREAM_HOST_TS_DECLARATION, /namespace lore|decide/)
})

// --- keepNotes: in the sandbox, or by what it is shown

const isDreamCode = (call: FakeCall) => call.prompt.some((m) => fakeText(m).includes(DREAM_CODE))
const isPick = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM_PICK)
const runCode = (code: string): FakeReply => ({ text: "", toolCalls: [{ name: "run_code", input: { code } }] })
const asText = (call: FakeCall) => call.prompt.map(fakeText).join("\n")

/** A story whose dream answers come from `script` (the n-th dream call, from 0), every other stage the default. */
const dreamer = (
  script: (call: FakeCall, n: number) => unknown,
  { model = {}, sandbox = true }: { model?: Partial<Model>; sandbox?: boolean } = {},
) => {
  const dreams: FakeCall[] = []
  const bound: Model = {
    ...fake((call): FakeReply => {
      if (isDreamCode(call) || isDream(call) || isPick(call)) {
        dreams.push(call)
        const out = script(call, dreams.length - 1)
        return isDreamCode(call) ? (out as FakeReply) : { text: JSON.stringify(out) }
      }
      const doc = readStage(call)
      return doc.phase === "narrate" ? { text: "Short." } : defaultAnswer(doc, { options: [] })
    }),
    ...model,
  }
  const s = makeSession({
    card: chat,
    rows: () => ({}),
    model: () => bound,
    ...(sandbox && { runCodeModeEffect: bunRunCodeModeEffect }),
  })
  const root = laid(s, { text: "Fog over the harbour." }).node!.id
  return { s, root, dreams }
}
const note = (key: string, body: string, turnRefs: readonly number[]) => ({
  key,
  summary: `about ${key}`,
  body,
  turnRefs,
})
const commit = (input: unknown): FakeReply => ({ text: "", toolCalls: [{ name: "commit", input }] })
const readThen = (keys: string[], input: unknown): FakeReply => ({
  text: "",
  toolCalls: [
    { name: "run_code", input: { code: `return await host.notes.read(${JSON.stringify(keys)})` } },
    { name: "commit", input },
  ],
})

test("in the sandbox a dream reads a note, then rewrites it", async () => {
  let next = NodeId.make(0)
  const t = dreamer(() =>
    readThen(["人物/林晚"], { notes: [note("人物/林晚", "She knows the captain lied.", [next])] }),
  )
  wrote(
    t.s.perform({
      kind: "setNote",
      node: t.root,
      key: "人物/林晚",
      summary: "trusting",
      body: "She trusts the captain.",
    }),
  )
  next = laid(t.s, { text: "The captain's lie comes out." }, t.root).node!.id
  const calls = await drain(t.s.prepareDream(next, true))
  assert.equal(t.dreams.length, 1)
  assert.equal(t.s.note(next, "人物/林晚").body, "She knows the captain lied.")
  assert.equal(t.s.log.nodes.get(next)!.dreamt, true)
  assert.ok(calls.length >= 1)
  for (const c of calls) assert.deepEqual([c.phase, c.task], ["direct", "dream"])
  const ask = asText(t.dreams[0])
  assert.match(ask, /<host_api>\ndeclare namespace host \{/)
  for (const space of ["state", "history", "notes"]) assert.match(ask, new RegExp(`namespace ${space} \\{`))
  assert.doesNotMatch(ask, /namespace lore|function decide/)
  assert.doesNotMatch(ask, /<note_bodies>/, "the sandbox reads bodies; none are shown")
  assert.match(ask, /<notes count="1" complete="true">\n人物\/林晚 — trusting/)
  assert.ok(t.dreams[0].tools?.some((tool) => tool.type === "function" && tool.name === "run_code"))
})

test("a sandbox rewrite of a note it did not read comes back as invalid_commit, and lands once read", async () => {
  let next = NodeId.make(0)
  const value = () => ({ notes: [note("人物/林晚", "She knows the captain lied.", [next])] })
  const t = dreamer((call, n) => {
    if (n === 0) return commit(value())
    assert.match(JSON.stringify(call.prompt), /invalid_commit[\s\S]*rewritten without reading it whole first/)
    return readThen(["人物/林晚"], value())
  })
  wrote(
    t.s.perform({
      kind: "setNote",
      node: t.root,
      key: "人物/林晚",
      summary: "trusting",
      body: "She trusts the captain.",
    }),
  )
  next = laid(t.s, { text: "The captain's lie comes out." }, t.root).node!.id
  await drain(t.s.prepareDream(next, true))
  assert.equal(t.dreams.length, 2)
  assert.equal(t.s.note(next, "人物/林晚").body, "She knows the captain lied.")
})

test("a sandbox dream merges two notes on one subject into one key", async () => {
  let next = NodeId.make(0)
  const t = dreamer(() =>
    readThen(["姜小白/保命法宝", "青玉扣/白玉小剑符"], {
      notes: [note("姜小白/保命法宝", "青玉扣即白玉小剑符：姜小白的保命法宝，可挡一击。", [t.root, next])],
      forget: ["青玉扣/白玉小剑符"],
    }),
  )
  wrote(
    t.s.perform({
      kind: "setNote",
      node: t.root,
      key: "姜小白/保命法宝",
      summary: "a charm",
      body: "姜小白贴身带着一枚青玉扣。",
    }),
  )
  wrote(
    t.s.perform({
      kind: "setNote",
      node: t.root,
      key: "青玉扣/白玉小剑符",
      summary: "a sword charm",
      body: "白玉小剑符能挡一击。",
    }),
  )
  next = laid(t.s, { text: "青玉扣碎开，原来正是白玉小剑符。" }, t.root).node!.id
  await drain(t.s.prepareDream(next, true))
  assert.deepEqual(
    t.s.detail(next).notes.map((n) => n.key),
    ["姜小白/保命法宝"],
  )
  assert.match(t.s.note(next, "姜小白/保命法宝").body, /白玉小剑符/)
})

test("hindsight: an old note read in one step is rewritten in the next, resting on its old turn and the new one", async () => {
  let next = NodeId.make(0)
  const t = dreamer((_call, n) =>
    n === 0
      ? runCode('return await host.notes.read(["人物/阿七"])')
      : commit({ notes: [note("人物/阿七", "阿七不是船夫，是盐帮的眼线。", [t.root, next])] }),
  )
  wrote(
    t.s.perform({ kind: "setNote", node: t.root, key: "人物/阿七", summary: "boatman", body: "阿七是雾港的船夫。" }),
  )
  const mid = laid(t.s, { text: "阿七摇船。" }, t.root).node!.id
  next = laid(t.s, { text: "盐帮的人朝阿七点头。" }, mid).node!.id
  await drain(t.s.prepareDream(next, true))
  assert.equal(t.dreams.length, 2)
  assert.equal(t.s.note(next, "人物/阿七").body, "阿七不是船夫，是盐帮的眼线。")
  assert.deepEqual(t.s.detail(next).notes.find((n) => n.key === "人物/阿七")!.turnRefs, [t.root, next])
  assert.equal(t.s.note(t.root, "人物/阿七").body, "阿七是雾港的船夫。", "the old turn keeps what was believed then")
})

test("a sandbox dream that commits {} is kept with no note changes", async () => {
  const t = dreamer(() => commit({}))
  wrote(t.s.perform({ kind: "setNote", node: t.root, key: "人物/林晚", summary: "guarded", body: "She counts exits." }))
  const next = laid(t.s, { text: "Nothing happens." }, t.root).node!.id
  const calls = await drain(t.s.prepareDream(next, true))
  assert.equal(t.s.log.nodes.get(next)!.dreamt, true)
  assert.equal(t.s.log.nodes.get(next)!.noteOps, undefined)
  for (const c of calls) assert.deepEqual([c.phase, c.task], ["direct", "dream"])
})

test("a first dream can commit on step one without starting QuickJS", async () => {
  const t = dreamer(() => commit(keep("人物/林晚", "She counts exits.", [0])))
  const next = laid(t.s, { text: "林晚 counts the exits." }, t.root).node!.id
  const calls = await drain(t.s.prepareDream(next, true))
  assert.equal(t.dreams.length, 1)
  assert.ok(isDreamCode(t.dreams[0]))
  assert.match(asText(t.dreams[0]), /<notes count="0" complete="true" \/>/)
  assert.deepEqual(
    t.dreams[0].tools?.map((t) => t.name),
    ["run_code", "commit"],
  )
  const out = calls[0].out as { budget: unknown; trace: { calls: { name: string }[] }[] }
  assert.deepEqual(
    out.trace[0].calls.map((c) => c.name),
    ["commit"],
  )
  assert.deepEqual(out.budget, { maxSteps: 8, stepTimeoutMs: 120000, timeoutMs: 300000, maxTotalOutputTokens: 24576 })
  assert.ok(t.dreams[0].tools?.some((tool) => tool.type === "function" && tool.name === "run_code"))
  assert.deepEqual(
    calls.map((c) => [c.phase, c.task]),
    [["direct", "dream"]],
  )
  assert.equal(t.s.note(next, "人物/林晚").body, "She counts exits.")
})

test("without tools, notes that fit are all shown in one answer", async () => {
  for (const opts of [{ model: { tools: false } }, { sandbox: false }]) {
    let next = NodeId.make(0)
    const t = dreamer(() => keep("人物/林晚", "She knows.", [next]), opts)
    wrote(
      t.s.perform({ kind: "setNote", node: t.root, key: "人物/林晚", summary: "guarded", body: "She counts exits." }),
    )
    wrote(t.s.perform({ kind: "setNote", node: t.root, key: "地点/雾港", summary: "a port", body: "It floods." }))
    next = laid(t.s, { text: "Later." }, t.root).node!.id
    const calls = await drain(t.s.prepareDream(next, true))
    assert.equal(t.dreams.length, 1)
    const ask = asText(t.dreams[0])
    assert.ok(ask.endsWith(DREAM))
    assert.match(
      ask,
      /<note_bodies>\n<note key="人物\/林晚">\nShe counts exits\.\n<\/note>\n\n<note key="地点\/雾港">\nIt floods\.\n<\/note>\n<\/note_bodies>/,
    )
    assert.doesNotMatch(ask, /<host_api>/)
    assert.deepEqual(
      calls.map((c) => [c.phase, c.task]),
      [["direct", "dream"]],
    )
    assert.equal(t.s.note(next, "人物/林晚").body, "She knows.")
  }
})

test("without tools, notes past the budget are picked first; rewriting an unpicked note is refused cleanly", async () => {
  let next = NodeId.make(0)
  const bad = dreamer(
    (_call, n) =>
      n === 0
        ? { inspect: ["地点/雾港", "无"] }
        : {
            notes: [note("地点/雾港", "It floods twice a year.", [next]), note("人物/林晚", "Unseen rewrite.", [next])],
          },
    { model: { tools: false } },
  )
  for (const [key, ch] of [
    ["人物/林晚", "x"],
    ["地点/雾港", "y"],
    ["物件/铁钥匙", "z"],
  ] as const)
    wrote(bad.s.perform({ kind: "setNote", node: bad.root, key, summary: `about ${key}`, body: ch.repeat(12_000) }))
  next = laid(bad.s, { text: "The tide rises." }, bad.root).node!.id
  await assert.rejects(drain(bad.s.prepareDream(next, true)), /rewritten without reading it whole first/)
  assert.equal(bad.s.log.nodes.get(next)!.dreamt, undefined, "partial refusal must not mark dreamt")
  assert.equal(bad.s.note(next, "人物/林晚").body, "x".repeat(12_000))

  // Rewriting only the picked note commits cleanly
  let next2 = NodeId.make(0)
  const t = dreamer(
    (_call, n) =>
      n === 0
        ? { inspect: ["地点/雾港", "无"] }
        : {
            notes: [note("地点/雾港", "It floods twice a year.", [next2])],
          },
    { model: { tools: false } },
  )
  for (const [key, ch] of [
    ["人物/林晚", "x"],
    ["地点/雾港", "y"],
    ["物件/铁钥匙", "z"],
  ] as const)
    wrote(t.s.perform({ kind: "setNote", node: t.root, key, summary: `about ${key}`, body: ch.repeat(12_000) }))
  next2 = laid(t.s, { text: "The tide rises." }, t.root).node!.id
  const calls = await drain(t.s.prepareDream(next2, true))
  assert.equal(t.dreams.length, 2)
  const [pick, answer] = t.dreams.map(asText)
  assert.ok(pick.endsWith(DREAM_PICK))
  assert.doesNotMatch(pick, /<note_bodies>/)
  assert.match(pick, /<notes count="3" complete="true">\n/)
  assert.ok(answer.endsWith(DREAM))
  assert.match(answer, /<note key="地点\/雾港">\ny{12000}\n<\/note>/)
  assert.doesNotMatch(answer, /<note key="人物\/林晚">|<note key="物件\/铁钥匙">/)
  assert.deepEqual(
    calls.map((c) => [c.phase, c.task]),
    [
      ["direct", "dream"],
      ["direct", "dream"],
    ],
  )
  assert.equal(t.s.note(next2, "地点/雾港").body, "It floods twice a year.")
  assert.equal(t.s.log.nodes.get(next2)!.dreamt, true)
})

test("step 4 end-to-end: free-RP card dreams, slides out of window, recalls note body into Zone 4, narrator echoes it", async () => {
  const freeCard = { ...chat, lore: [], state: undefined }
  const seenNarrate: string[] = []
  let lookupCalls = 0
  const s = makeSession({
    card: freeCard,
    rows: () => ({}),
    model: () =>
      fake((call) => {
        if (isDream(call)) {
          return {
            text: JSON.stringify({
              notes: [
                {
                  key: "约定/青玉扣",
                  summary: "林晚把青玉扣交给你作信物，约定中秋在城南茶楼相见",
                  body: "林晚将一枚刻着竹叶的青玉扣交给你，说若中秋前平安脱身，便在城南老茶楼凭玉扣相认。",
                  turnRefs: [1],
                },
              ],
              forget: [],
            }),
          }
        }
        const doc = readStage(call)
        if (doc.phase === "lookup") {
          lookupCalls++
          return { text: JSON.stringify({ deliver: [], recallNotes: ["约定/青玉扣"] }) }
        }
        if (doc.phase === "narrate") {
          const allText = said(call)
            .map((m) => m.text)
            .join("\n")
          seenNarrate.push(allText)
          const echoed = allText.includes("刻着竹叶的青玉扣")
            ? "你摸了摸怀里刻着竹叶的青玉扣，走向城南老茶楼。"
            : "街上人来人往。"
          return { text: echoed }
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "暮色四合。" }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "收下林晚的信物。" } })))
  const t1 = s.log.head!
  // Dream writes the note on t1
  await drain(s.prepareDream(t1, true))
  assert.equal(
    s.note(t1, "约定/青玉扣").body,
    "林晚将一枚刻着竹叶的青玉扣交给你，说若中秋前平安脱身，便在城南老茶楼凭玉扣相认。",
  )

  // Before sliding out of window: note is not dormant, so lookup does NOT run (0 cost)
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t1, input: { text: "继续赶路。" } })))
  const t2 = s.log.head!
  assert.equal(lookupCalls, 0)
  assert.equal(s.log.nodes.get(t2)!.recalledNotes, undefined)

  // Cross a boundary so t1 slides out of the active narrate window
  const ch2 = laid(s, { text: "数月后，中秋将至。" }, t2, { boundary: true }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "去赴林晚的约。" } })))
  const t3 = s.log.head!

  assert.equal(lookupCalls, 1)
  const node3 = s.log.nodes.get(t3)!
  assert.equal(node3.deliveries.length, 0, "recalled note stays out of DeliverySnapshot / residency")
  assert.deepEqual(node3.recalledNotes, [
    {
      key: "约定/青玉扣",
      summary: "林晚把青玉扣交给你作信物，约定中秋在城南茶楼相见",
      bodyHash: hashUtf8("林晚将一枚刻着竹叶的青玉扣交给你，说若中秋前平安脱身，便在城南老茶楼凭玉扣相认。"),
      turnRefs: [t1],
    },
  ])
  const lastNarrate = seenNarrate.at(-1)!
  assert.match(lastNarrate, /<recalled_context>[\s\S]*刻着竹叶的青玉扣[\s\S]*<\/recalled_context>/)
  assert.match(node3.reply.map((p) => p.text).join(""), /刻着竹叶的青玉扣/)
})

test("step 4 decision model: dormant note joins lookupQuestions and delivers body from CAS with zero LLM lookup calls", async () => {
  const freeCard = { ...chat, lore: [], state: undefined }
  let llmLookupCalls = 0
  let decisionCalls = 0
  const seenNarrate: string[] = []
  const s = makeSession({
    card: freeCard,
    rows: () => ({}),
    decision: () => ({
      mode: "native",
      modelId: "test-decision",
      decide: (_state, questions) => {
        decisionCalls++
        const out: Record<string, { probability: number }> = {}
        for (const [k, q] of Object.entries(questions)) {
          out[k] = { probability: q.instructions.includes("青玉扣") ? 0.92 : 0.05 }
        }
        return Effect.succeed({
          answers: out as never,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
        })
      },
    }),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "lookup") {
          llmLookupCalls++
          return { text: JSON.stringify({ deliver: [], recallNotes: [] }) }
        }
        if (doc.phase === "narrate") {
          seenNarrate.push(
            said(call)
              .map((m) => m.text)
              .join("\n"),
          )
          return { text: "ok" }
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id
  wrote(
    s.perform({ kind: "setNote", node: root, key: "约定/青玉扣", summary: "中秋茶楼信物", body: "青玉扣上刻着竹叶。" }),
  )
  wrote(s.perform({ kind: "setNote", node: root, key: "地点/北门", summary: "北门紧闭", body: "北门夜里落锁。" }))
  const ch2 = laid(s, { text: "第二章。" }, root, { boundary: true }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "摸出玉扣去茶楼。" } })))
  const t = s.log.head!

  assert.equal(decisionCalls, 1)
  assert.equal(llmLookupCalls, 0, "Decision hit settles without calling calls.obj")
  assert.deepEqual(
    s.log.nodes.get(t)!.recalledNotes?.map((n) => n.key),
    ["约定/青玉扣"],
  )
  assert.match(seenNarrate.at(-1)!, /<recalled_context>[\s\S]*青玉扣上刻着竹叶。[\s\S]*<\/recalled_context>/)
  assert.doesNotMatch(seenNarrate.at(-1)!, /北门夜里落锁/)
})

test("lookup can read dormant notes in the sandbox and commit recallNotes", async () => {
  const freeCard = { ...chat, lore: [], state: undefined }
  let sawRunCode = false
  const seenNarrate: string[] = []
  const s = makeSession({
    card: freeCard,
    rows: () => ({}),
    runCodeModeEffect: bunRunCodeModeEffect,
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "lookup") {
          if (call.tools?.some((t) => t.type === "function" && t.name === "run_code")) sawRunCode = true
          return readThen(["笔记/n17"], { deliver: [], recallNotes: ["笔记/n17"] })
        }
        if (doc.phase === "narrate") {
          seenNarrate.push(
            said(call)
              .map((m) => m.text)
              .join("\n"),
          )
          return { text: "ok" }
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id
  for (let i = 1; i <= 17; i++) {
    wrote(
      s.perform({ kind: "setNote", node: root, key: `笔记/n${i}`, summary: `摘要 ${i}`, body: `正文内容第 ${i} 条。` }),
    )
  }
  const ch2 = laid(s, { text: "第二章。" }, root, { boundary: true }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "查第17条。" } })))
  const t = s.log.head!

  assert.equal(sawRunCode, true)
  assert.deepEqual(
    s.log.nodes.get(t)!.recalledNotes?.map((n) => n.key),
    ["笔记/n17"],
  )
  assert.match(seenNarrate.at(-1)!, /<recalled_context>[\s\S]*正文内容第 17 条。[\s\S]*<\/recalled_context>/)
})

test("dream directories describe whether every key is listed", () => {
  for (const count of [0, 64, 65]) {
    const { notes } = notesOf(Array.from({ length: count }, (_, i) => [`人物/${i}`, "body"] as const))
    const ref = dreamReference([turn], notes, { codeMode: true }).join("\n")
    assert.ok(ref.includes(`<notes count="${count}" complete="${count <= 64}"`))
    assert.equal(ref.includes("人物/63 —"), count === 64)
    assert.ok(dreamReference([turn], notes).join("\n").includes(`<notes count="${count}" complete="true"`))
  }
})

test("a probe assembling a valid nonempty DreamOutput from whole notes never advances the cursor", async () => {
  const t = dreamer((_call, n) =>
    n === 7
      ? { text: "done" }
      : runCode(`
    const {notes:[meta]}=await host.notes.list("人物")
    const [whole]=await host.notes.read([meta.key])
    return {notes:[{key:meta.key,summary:meta.summary,body:whole.body,turnRefs:whole.turnRefs}]}
  `),
  )
  wrote(t.s.perform({ kind: "setNote", node: t.root, key: "人物/林晚", summary: "guarded", body: "She knows." }))
  const next = laid(t.s, { text: LONG }, t.root).node!.id
  await assert.rejects(drain(t.s.prepareDream(next)), /budget_exhausted: steps/)
  assert.equal(t.dreams.length, 8)
  // the last step reads the probe before it, keeps every tool, and its own closing words say run_code will not run
  assert.match(JSON.stringify(t.dreams[7].prompt.at(-2)), /She knows/)
  assert.match(JSON.stringify(t.dreams[7].prompt.at(-1)), /last step: run_code will not run.*Call commit/)
  assert.deepEqual(
    t.dreams[7].tools?.map((t) => t.name),
    ["run_code", "commit"],
  )
  assert.equal(t.s.log.nodes.get(next)!.dreamt, undefined)
  assert.equal(t.s.log.nodes.get(next)!.noteOps, undefined)
  assert.equal(t.s.prepareDream(laid(t.s, { text: "短句" }, next).node!.id), undefined)
})

test("dream covers the oldest contiguous prefix and only sees that prefix, including in host history", async () => {
  let dropTip = false
  const t = dreamer((call, n) => {
    if (n === 0) return runCode('return { kind: "inspect", value: await host.history.recent(10) }')
    if (n === 1) {
      // Optional `{ kind: "inspect", value }` envelope is unwrapped transparently on the wire.
      assert.doesNotMatch(JSON.stringify(call.prompt.at(-1)), /"kind":"inspect"/)
      if (dropTip) wrote(t.s.perform({ kind: "drop", node: second }))
      return commit(keep("A", "First", [first]))
    }
    return commit(keep("B", "Second", [second]))
  })
  laid(t.s, { text: "sibling" }, t.root)
  const first = laid(t.s, { text: "OLD" + LONG }, t.root).node!.id
  let second = laid(t.s, { text: "FUTURE" + LONG }, first).node!.id
  // Dropping tip `second` while the older prefix anchored at `first` is dreaming does not discard `first`'s commit.
  dropTip = true
  await drain(t.s.prepareDream(second))
  assert.match(asText(t.dreams[0]), new RegExp(`<turn id="${first}">`))
  assert.doesNotMatch(JSON.stringify(t.dreams[1].prompt), /FUTURE/)
  assert.equal(t.s.log.nodes.get(first)!.dreamt, true)
  assert.equal(t.s.log.nodes.get(first)!.noteOps?.length, 1)
  second = laid(t.s, { text: "FUTURE" + LONG }, first).node!.id
  dropTip = false
  await drain(t.s.prepareDream(second))
  assert.match(asText(t.dreams[2]), /FUTURE/)
  assert.doesNotMatch(asText(t.dreams[2]), /OLD/)
  assert.equal(t.s.log.nodes.get(second)!.dreamt, true)
  assert.equal(t.s.note(second, "A").body, "First")
  assert.equal(t.s.note(second, "B").body, "Second")
})

test("automatic failures wait for 8000 additional tokens on that branch; manual requests bypass backoff", async () => {
  let fail = true
  const t = stage(() => (fail ? "invalid" : {}))
  const base = laid(t.s, { text: LONG }).node!.id
  await assert.rejects(t.run(t.s.prepareDream(base)))
  assert.equal(t.s.prepareDream(base), undefined)
  const short = laid(t.s, { text: "雨".repeat(6399) }, base).node!.id
  assert.equal(t.s.prepareDream(short), undefined)
  fail = false
  const sibling = laid(t.s, { text: LONG }, null).node!.id
  await t.run(t.s.prepareDream(sibling))
  const enough = laid(t.s, { text: "雨".repeat(6400) }, base).node!.id
  await t.run(t.s.prepareDream(enough))
  assert.equal(t.s.prepareDream(short), undefined)
  await t.run(t.s.prepareDream(short, true))
  assert.equal(t.s.log.nodes.get(short)!.dreamt, true)
  assert.match(t.dreams().at(-1)!.prompt.map(fakeText).join("\n"), /雾港的夜里/)
})

test("a new boundary bypasses automatic dream backoff without 8000 new tokens", async () => {
  let broken = true
  const t = stage(() => (broken ? "invalid" : {}))
  const root = laid(t.s, { text: LONG }).node!.id
  await assert.rejects(t.run(t.s.prepareDream(root)))
  broken = false
  const next = laid(t.s, { text: "下一章" }, root, { boundary: true }).node!.id
  await t.run(t.s.prepareDream(next))
  assert.equal(t.s.log.nodes.get(next)!.dreamt, true)
})

test("a contiguous 32,000-token prefix includes its last whole turn and leaves the next one fresh", async () => {
  const t = stage(() => ({}))
  const first = laid(t.s, { text: "雨".repeat(12800) }).node!.id
  const end = laid(t.s, { text: "雪".repeat(12800) }, first).node!.id
  const tail = laid(t.s, { text: "风" }, end).node!.id
  await t.run(t.s.prepareDream(tail))
  assert.equal(t.s.log.nodes.get(first)!.dreamt, undefined)
  assert.equal(t.s.log.nodes.get(end)!.dreamt, true)
  assert.equal(t.s.log.nodes.get(tail)!.dreamt, undefined)
  assert.equal(t.s.prepareDream(tail), undefined)
  await t.run(t.s.prepareDream(tail, true))
  assert.equal(t.s.log.nodes.get(tail)!.dreamt, true)
})

test("a single oversized turn goes whole and alone and only a successful retry advances the cursor", async () => {
  let fail = true
  const t = stage(() => (fail ? "invalid" : keep("A", "First", [0])))
  const text = "开始" + "雨".repeat(26_000) + "结束"
  const first = laid(t.s, { text }).node!.id
  const next = laid(t.s, { text: "later scene" }, first).node!.id
  await assert.rejects(t.run(t.s.prepareDream(next)))
  assert.equal(t.s.log.nodes.get(first)!.dreamt, undefined)
  assert.equal(t.s.log.nodes.get(next)!.dreamt, undefined)
  fail = false
  await t.run(t.s.prepareDream(next, true))
  for (const request of t.dreams()) {
    const prompt = request.prompt.map(fakeText).join("\n")
    assert.ok(prompt.includes(text))
    assert.ok(!prompt.includes(`<turn id="${next}">`))
  }
  assert.equal(t.s.log.nodes.get(first)!.dreamt, true)
  assert.equal(t.s.note(first, "A").body, "First")
  assert.equal(t.s.log.nodes.get(next)!.dreamt, undefined)
  assert.equal(t.s.prepareDream(next), undefined)
})
