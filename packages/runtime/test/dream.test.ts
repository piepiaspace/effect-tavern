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
import { DREAM } from "../src/context-engine/prompts.ts"
import type { Hat } from "../src/fragment.ts"
import { HatId, NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { makeSession, outcome, Rejected, type Event, type Events } from "../src/session.ts"
import type { ObjectId } from "../src/storage.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const LONG = "雾港的夜里，她数着出口。".repeat(700)
const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)
const said = (call: FakeCall) => call.prompt.map((m) => ({ role: m.role, text: fakeText(m) }))
const keep = (key: string, body: string, turnRefs: readonly number[]) => ({
  notes: [{ key, summary: `about ${key}`, body, turnRefs }],
})
type Calls = Extract<Event, { kind: "call" }>[]

const stage = (answer: (call: FakeCall) => unknown, model: Partial<Model> = {}, hats: Record<string, Hat> = {}) => {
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
  const s = makeSession({ card: chat, rows: () => ({}), model: () => bound, hat: (id) => hats[id] })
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

test("a warm dream is the next narration's own prefix with the task after it: no tool, no format, no cache write", async () => {
  const t = stage(() => ({}), { format: "openai-compatible" })
  const root = t.s.greet({ text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  const calls = await t.run(t.s.prepareDream(first))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].task, "dream")
  assert.equal(calls[0].cache, "off")
  await t.act("Go on.")
  const [dream] = t.dreams()
  const narrate = t.asked.filter((c) => !isDream(c) && readStage(c).phase === "narrate").at(-1)!
  const prefix = said(dream).slice(0, -1)
  assert.ok(prefix.some((m) => m.text === LONG))
  assert.deepEqual(said(narrate).slice(0, prefix.length), prefix)
  assert.deepEqual(dream.tools, narrate.tools)
  assert.deepEqual(dream.toolChoice, narrate.toolChoice)
  assert.deepEqual(dream.responseFormat, narrate.responseFormat)
  assert.match(fakeText(dream.prompt.at(-1)!), new RegExp(`#${first} — Wait\\.`))
})

test("where the prefix is not read back for free, a dream sends the fresh turns alone", async () => {
  const tool: Hat = { id: HatId.make("tool"), name: "tool", deliver: "tool" }
  for (const [model, hats] of [
    [{ format: "anthropic" }, {}],
    [{ format: "openai-compatible", cache: "off" }, {}],
    [{ format: "openai-compatible", hat: "tool" }, { tool }],
  ] as [Partial<Model>, Record<string, Hat>][]) {
    const t = stage(() => ({}), model, hats)
    const root = t.s.greet({ text: "Fog." }).node!.id
    // written straight into the log: the tool hat's narration is not what is tested
    const first = t.s.greet({ text: LONG }, root).node!.id
    const calls = await t.run(t.s.prepareDream(first))
    assert.equal(calls[0].cache, "off")
    const [dream] = t.dreams()
    assert.equal(dream.responseFormat?.type, "json")
    assert.match(
      said(dream)
        .map((m) => m.text)
        .join("\n"),
      new RegExp(`<turn id="${first}">`),
    )
  }
})

test("a narrator that answers in prose is asked once more on its own; what fails is not tried every turn", async () => {
  let spoken = 0
  const t = stage(
    (call) =>
      call.responseFormat?.type === "json" ? keep("人物/林晚", "She counts exits.", [1]) : (spoken++, "She smiles."),
    {
      format: "openai-compatible",
    },
  )
  const root = t.s.greet({ text: "Fog." }).node!.id
  const first = await t.act("Wait.", root)
  const calls = await t.run(t.s.prepareDream(first))
  assert.equal(spoken, 1)
  assert.deepEqual(
    calls.map((c) => !!c.fault),
    [true, false],
  )
  assert.equal(t.s.note(first, "人物/林晚").body, "She counts exits.")
  assert.equal(t.s.log.nodes.get(first)!.dreamt, true)

  const broken = stage(() => "no", { format: "anthropic" })
  const r = broken.s.greet({ text: "Fog." }).node!.id
  const one = await broken.act("Wait.", r)
  await assert.rejects(broken.run(broken.s.prepareDream(one)))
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
    // past three long scenes the dream also asks for a handoff, so its task no longer ends the request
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
  const { open } = dreamReference([fresh], adjusted, (hs) => new Map(hs.map((h) => [h, bodies.get(h)!])), false)
  assert.ok(open.has("人物/林晚"), "key-matched older note stays open")
  assert.ok(open.has("地点/雾港"), "summary-matched older note stays open")
  assert.ok(open.size < adjusted.size, "budget still caps total bodies")
})

test("a chapter boundary triggers automatic dreaming under the token threshold; missing narrate falls back to direct", async () => {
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
  assert.ok(events, "boundary node triggers automatic dream below 8K tokens")
  const calls: Calls = []
  await Effect.runPromise(
    Stream.runForEach(events, (e) =>
      Effect.sync(() => {
        if (e.kind === "call") calls.push(e)
      }),
    ),
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].fault, undefined, "missing narrate records no fault before falling back to direct")
  assert.equal(s.note(endOfAct, "章节/第一幕").body, "Act one closed.")
  assert.equal(s.prepareDream(endOfAct), undefined, "already dreamt boundary does not re-trigger")
})

test("heterogeneous direct vs narrate skips warm onTop and runs alone on direct", async () => {
  const narrateAsked: FakeCall[] = []
  const directAsked: FakeCall[] = []
  const narrateModel: Model = {
    ...fake((call): FakeReply => {
      narrateAsked.push(call)
      return { text: LONG }
    }),
    connection: "conn/narrate",
    format: "openai-compatible",
  }
  const directModel: Model = {
    ...fake((call): FakeReply => {
      directAsked.push(call)
      if (isDream(call)) return { text: JSON.stringify(keep("地点/雾港", "Foggy pier.", [1])) }
      return defaultAnswer(readStage(call), { options: [] })
    }),
    connection: "conn/direct",
    format: "openai-compatible",
  }
  const s = makeSession({
    card: chat,
    rows: () => ({}),
    model: (phase) => (phase === "narrate" ? narrateModel : directModel),
  })
  const root = s.greet({ text: "Fog." }).node!.id
  const first = (await Effect.runPromise(outcome(s.act(root, { text: "Wait." })))).id
  narrateAsked.length = 0
  directAsked.length = 0
  const events = s.prepareDream(first)
  assert.ok(events)
  await Effect.runPromise(Stream.runDrain(events))
  assert.equal(narrateAsked.length, 0, "heterogeneous direct must not call narrate for warm onTop")
  assert.equal(directAsked.length, 1, "dream runs alone on direct")
  assert.equal(directAsked[0].responseFormat?.type, "json")
  assert.equal(s.note(first, "地点/雾港").body, "Foggy pier.")
})

test("prewarm with valid handoff and all notes refused commits handoff without setting dreamt", async () => {
  const proseChunk = "The harbour mist thickens around the stone pier. ".repeat(6)
  const model: Model = {
    ...fake((call): FakeReply => {
      const last = fakeText(call.prompt.at(-1)!)
      if (last.includes(DREAM)) {
        return {
          text: JSON.stringify({
            notes: [{ key: "bad", summary: "bad", body: "bad", turnRefs: [999] }],
            handoff: "Standby handoff preserved despite refused note.",
          }),
        }
      }
      const doc = readStage(call)
      return doc.phase === "narrate" ? { text: proseChunk } : defaultAnswer(doc, { options: [] })
    }),
    format: "anthropic",
  }
  const s = makeSession({
    card: chat,
    rows: () => ({}),
    model: () => model,
    policy: { lowTarget: 950, prewarm: 850, swapCeiling: 1600, keep: 4 },
  })
  const n0 = s.greet({ text: proseChunk }).node!.id
  const n1 = (await Effect.runPromise(outcome(s.act(n0, { text: "Walk." })))).id
  const n2 = (await Effect.runPromise(outcome(s.act(n1, { text: "Listen." })))).id
  const events = s.prepareDream(n2)
  assert.ok(events)
  await Effect.runPromise(Stream.runDrain(events))
  const committed = s.log.nodes.get(n2)!
  assert.equal(committed.handoff, "Standby handoff preserved despite refused note.")
  assert.equal(committed.dreamt, undefined, "dreamt must stay unset when all note ops were refused")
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
          return {
            text: JSON.stringify({
              ...keep("人物/林晚", "Dream body.", [1]),
              handoff: "Dream handoff.",
            }),
          }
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
    assert.equal(afterStale.handoff, undefined, `${target}: stale dream must not write handoff`)

    // Because base was removed from story.tried on stale abort, prepareDream(base) can run again on the updated scene.
    const retry = s.prepareDream(base)
    assert.ok(retry, `${target}: updated scene at base must be eligible to dream again`)
    await Effect.runPromise(Stream.runDrain(retry))
    assert.equal(s.log.nodes.get(base)!.dreamt, true)
    assert.equal(s.note(base, "人物/林晚").body, "Dream body.")
    assert.equal(s.log.nodes.get(base)!.handoff, "Dream handoff.")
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
          text: JSON.stringify({
            ...keep("人物/林晚", "Dreamt note.", [1]),
            handoff: "Fresh handoff.",
          }),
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
  assert.equal(committed.handoff, "Fresh handoff.")
  assert.deepEqual(committed.motifs, ["The bell tower at dusk."])
  assert.equal(s.note(base, "人物/林晚").body, "Dreamt note.")
  assert.equal(s.note(base, "地点/雾港").body, "Player wrote this.")
})
