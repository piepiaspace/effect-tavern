import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { createOffstageHost } from "../src/context-engine/host.ts"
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
  const card: Card = { ...chat, director: { playbook: "The west gate is closed." } }
  const s = makeSession({ card, rows: () => ({}), model: () => bound, hat: (id) => hats[id] })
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

test("every off-stage pass is told the notes; host.notes reads them within the budget", async () => {
  const t = stage(() => ({}))
  const root = t.s.greet({ text: "Fog." }).node!.id
  t.s.setNote(root, { key: "人物/林晚", summary: "guarded", body: "She counts exits." })
  const first = await t.act("Wait.", root)
  await t.run(t.s.prepareNotebook(first, () => true))
  const direct = t.asked.filter((c) => readStage(c).phase === "direct")
  assert.ok(direct.length >= 2)
  for (const c of direct)
    assert.match(
      said(c)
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
