import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall, type FakeReply, type Model } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { CHRONICLE_BUDGET_TOKENS, windowBudget } from "../src/budget.ts"
import type { Card } from "../src/card.ts"
import { historyOf } from "../src/capabilities/engine.ts"
import {
  CHRONICLE_WRAPPER_TOKENS,
  chronicleAt,
  chronicleEntryTokens,
  projectChronicle,
} from "../src/context-engine/chronicle.ts"
import { dreamReference, planDream, validateDreamCommit } from "../src/context-engine/dream.ts"
import { makeNoteFold } from "../src/context-engine/notes.ts"
import { stageView } from "../src/context-engine/stage-view.ts"
import { DREAM } from "../src/context-engine/prompts.ts"
import { CardId, NodeId, StoryId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"
import { sameScene } from "../src/pipeline/stages/background.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome, type Events } from "../src/session.ts"
import { committed, laid } from "../support/perform.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)
const runAll = (events: Events | undefined) => Effect.runPromise(Stream.runDrain(events!))

const makeTurn = (id: number, parent: number | null, extra: Partial<Turn> = {}): Turn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text: `Player line ${id}` },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: `Prose for turn ${id}.` }],
  theaters: {},
  ...extra,
})

test("dreamReference strips off-stage input.note and automatic Passage.note from Player's line", () => {
  const playerWithNote = makeTurn(1, null, {
    input: { text: "I hand over the brass key.", note: "OOC: make him suspicious of the iron key" },
    reply: [{ type: "text", text: "He takes the brass key without a word." }],
  })
  const noteOnly = makeTurn(2, 1, {
    input: { text: "", note: "OOC: skip ahead to midnight" },
    reply: [{ type: "text", text: "The bell strikes twelve." }],
  })
  const passageNote = makeTurn(3, 2, {
    input: { text: "", note: "Automatic passage director note: reset the courtyard lamps." },
    passage: true,
    boundary: "chapter",
    reply: [{ type: "text", text: "Dawn breaks over the empty courtyard." }],
  })

  const ref = dreamReference([playerWithNote, noteOnly, passageNote], new Map()).join("\n")
  assert.match(ref, /Player's line: I hand over the brass key\./)
  assert.doesNotMatch(ref, /OOC: make him suspicious/)
  assert.doesNotMatch(ref, /OOC: skip ahead to midnight/)
  assert.doesNotMatch(ref, /Automatic passage director note/)
  // Turns 2 and 3 have no spoken player line, so they must not carry "Player's line:"
  const turn2Block = ref.match(/<turn id="2">[\s\S]*?<\/turn>/)?.[0] ?? ""
  const turn3Block = ref.match(/<turn id="3">[\s\S]*?<\/turn>/)?.[0] ?? ""
  assert.doesNotMatch(turn2Block, /Player's line:/)
  assert.doesNotMatch(turn3Block, /Player's line:/)
})

test("planDream validates chronicle entries independently and decouples them from refused note drafts", () => {
  const t0 = makeTurn(0, null, { dreamt: true })
  const t1 = makeTurn(1, 0)
  const t2 = makeTurn(2, 1)
  const path = [t0, t1, t2]
  const fresh = [t1, t2]
  const notes = makeNoteFold()([
    makeTurn(0, null, {
      noteOps: [
        {
          op: "upsert",
          note: {
            key: "people/alin",
            summary: "old",
            bodyHash: "0".repeat(64) as never,
            turnRefs: [NodeId.make(0)],
            updatedAtTurn: NodeId.make(0),
          },
        },
      ],
    }),
  ])

  // Note rewrite is refused (not read whole), one chronicle entry is out-of-slice (cites turn 0),
  // one is empty, and one is valid with unsorted/duplicate fresh turnRefs [2, 1, 2].
  const out = {
    notes: [{ key: "people/alin", summary: "new", body: "rewritten blindly", turnRefs: [1] }],
    chronicle: [
      { text: "   ", turnRefs: [1] },
      { text: "Cites already-dreamt turn 0.", turnRefs: [0, 1] },
      { text: "  Handed over the brass key, then denied seeing it.  ", turnRefs: [2, 1, 2] },
    ],
  }

  const plan = planDream(path, { before: notes, now: notes, read: new Set(), fresh }, out)
  assert.equal(plan.ops.length, 0)
  assert.equal(plan.chronicle.length, 1)
  assert.deepEqual(plan.chronicle[0], {
    text: "Handed over the brass key, then denied seeing it.",
    turnRefs: [NodeId.make(1), NodeId.make(2)],
  })
  assert.equal(plan.refused.length, 3)

  // validateDreamCommit allows the commit through because a valid chronicle entry survived the refused note draft
  const check = validateDreamCommit(path, notes, new Set(), out, fresh)
  assert.equal(check.ok, true)

  // When NO valid chronicle entry exists, refused notes still fail validation
  const badOnly = validateDreamCommit(
    path,
    notes,
    new Set(),
    { notes: out.notes, chronicle: [{ text: "bad ref", turnRefs: [0] }] },
    fresh,
  )
  assert.equal(badOnly.ok, false)
})

test("dream lands valid chronicle on slice.anchor even when note draft is refused, and empty chronicle advances dreamt", async () => {
  const asked: FakeCall[] = []
  let dreamReply: unknown = {}
  const bound: Model = fake((call): FakeReply => {
    asked.push(call)
    if (isDream(call)) return { text: JSON.stringify(dreamReply) }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: "Scene prose." } : defaultAnswer(doc, { options: [] })
  })
  const s = makeSession({ card: chat, rows: () => ({}), model: () => bound })
  const r = laid(s, { text: "Opening." }).node!.id
  // Seed an existing note on root, then make a huge body? Easier: seed note via setNote, then test dreamOn via
  // a direct dream where notes fit — wait: when notes fit in direct mode, all notes are auto-accepted.
  // To trigger a refused note draft in direct mode, rewrite a note with an off-branch turnRef (99) while providing a valid chronicle!
  const t1 = laid(s, { text: "Gave the brass key." }, r).node!.id
  dreamReply = {
    notes: [{ key: "items/key", summary: "bad", body: "invalid ref", turnRefs: [99] }],
    chronicle: [{ text: "Handed over the brass key at the gate.", turnRefs: [r, t1] }],
  }
  await runAll(s.prepareDream(t1, true))
  const anchor = s.log.nodes.get(t1)!
  assert.equal(anchor.dreamt, true)
  assert.equal(anchor.noteOps, undefined)
  assert.deepEqual(anchor.chronicle, [{ text: "Handed over the brass key at the gate.", turnRefs: [r, t1] }])

  // Next slice returns empty chronicle: still advances dreamt without adding chronicle
  const t2 = laid(s, { text: "Small talk." }, t1).node!.id
  dreamReply = { chronicle: [] }
  await runAll(s.prepareDream(t2, true))
  assert.equal(s.log.nodes.get(t2)!.dreamt, true)
  assert.equal(s.log.nodes.get(t2)!.chronicle, undefined)
})

test("projectChronicle enforces strict retired-window eligibility, budget packing, and undreamt counts", () => {
  const t0 = makeTurn(0, null)
  const t1 = makeTurn(1, 0, {
    dreamt: true,
    chronicle: [
      { text: "A".repeat(400), turnRefs: [NodeId.make(0)] },
      { text: "B".repeat(400), turnRefs: [NodeId.make(1)] },
    ],
  })
  const t2 = makeTurn(2, 1, {
    dreamt: true,
    chronicle: [{ text: "Spans cut.", turnRefs: [NodeId.make(1), NodeId.make(2)] }],
  })
  const t3 = makeTurn(3, 2) // undreamt

  // Active window contains [2, 3]: turns [0, 1] are retired.
  // Entry citing [1, 2] straddles the cut and must NOT be selected!
  const proj = projectChronicle(
    [t0, t1, t2, t3],
    new Set([NodeId.make(2), NodeId.make(3)]),
    new Set([NodeId.make(3)]),
    CHRONICLE_BUDGET_TOKENS,
  )
  assert.deepEqual(
    proj.entries.map((e) => e.turnRefs),
    [[NodeId.make(0)], [NodeId.make(1)]],
  )
  assert.equal(proj.omittedByBudget, 0)
  assert.equal(proj.undreamtTurns, 0) // t3 is still inside active window

  // Tight budget keeps only the newest eligible entry (B), omitting A
  const tight = projectChronicle(
    [t0, t1, t2, t3],
    new Set([NodeId.make(2), NodeId.make(3)]),
    new Set([NodeId.make(3)]),
    200,
  )
  assert.equal(tight.entries.length, 1)
  assert.deepEqual(tight.entries[0].turnRefs, [NodeId.make(1)])
  assert.equal(tight.omittedByBudget, 1)

  // When t3 also exits the window undreamt, undreamtTurns reports 1
  const allRetired = projectChronicle([t0, t1, t2, t3], new Set(), new Set([NodeId.make(3)]), CHRONICLE_BUDGET_TOKENS)
  assert.equal(allRetired.entries.length, 3)
  assert.equal(allRetired.undreamtTurns, 1)
})

test("a later dream on an ancestor cannot reverse the chronicle or evict the newer entry", () => {
  const early = { text: "Fog fell.", turnRefs: [NodeId.make(0)] }
  const late = { text: "Fog rose.", turnRefs: [NodeId.make(1)] }
  // The dream on #2 cited #0. A fork then dreamt the shared prefix through #1, citing #1.
  const path = [
    makeTurn(0, null),
    makeTurn(1, 0, { dreamt: true, chronicle: [late] }),
    makeTurn(2, 1, { dreamt: true, chronicle: [early] }),
  ]
  const project = (budget?: number) => chronicleAt(path, path.length, () => true, undefined, budget)
  const tight = project(CHRONICLE_WRAPPER_TOKENS + chronicleEntryTokens(late))
  assert.deepEqual(tight.entries, [late])
  assert.equal(tight.omittedByBudget, 1)
  assert.deepEqual(project().entries, [early, late])
})

test("Zone 2 <chronicle> surfaces across boundary: chapter (even with no cutAfter), clears on reset, and matches previewNarrate", async () => {
  const chapterCard: Card = {
    id: CardId.make("chronicle-chapter"),
    title: "Chronicle Chapter",
    fiction: [{ id: "f1", role: "system", text: "A harbour town." }],
    greetings: [{ text: "Fog covers the pier." }],
    lore: [],
    guard: [],
    pipeline: { record: false },
  }

  const narrateCalls: FakeCall[] = []
  let dreamChronicle: { text: string; turnRefs: number[] }[] = []
  const bound: Model = fake((call): FakeReply => {
    if (isDream(call)) return { text: JSON.stringify({ chronicle: dreamChronicle }) }
    const doc = readStage(call)
    if (doc.phase === "narrate") {
      narrateCalls.push(call)
      return { text: "The narrator replies." }
    }
    return defaultAnswer(doc, { options: [] })
  })

  // Large ceiling so window.cut.cutAfter is undefined throughout
  const s = makeSession({
    card: chapterCard,
    rows: () => ({}),
    model: () => bound,
    budget: () => windowBudget({ install: { ceiling: 128_000 } }),
  })

  const g = laid(s, { text: "Fog covers the pier." }).node!.id
  const t1 = (
    await Effect.runPromise(
      outcome(s.perform({ kind: "advance", parent: g, input: { text: "Hand over the brass key." } })),
    )
  ).id

  // Dream Chapter 1 with a chronicle entry
  dreamChronicle = [{ text: "The protagonist handed over the brass key on the pier.", turnRefs: [g, t1] }]
  await runAll(s.prepareDream(t1, true))

  // Still in Chapter 1 with everything in active window: NO <chronicle> yet
  const t2 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t1, input: { text: "Walk inland." } })))
  ).id
  const ch1Prompt = narrateCalls
    .at(-1)!
    .prompt.map((m) => fakeText(m))
    .join("\n")
  assert.doesNotMatch(ch1Prompt, /<chronicle>/)
  assert.equal(s.detail(t2).chronicle, undefined)

  // Open Chapter 2 (`boundary: "chapter"`): previous chapter exits active window even though cutAfter is undefined
  const ch2Node = laid(s, { text: "Chapter 2 begins at dawn." }, t2, { boundary: "chapter" }).node!.id
  assert.equal(s.log.nodes.get(ch2Node)!.boundary, "chapter")

  // TurnDetail on ch2Node already exposes Chapter 1's chronicle (even though cutAfter is undefined!)
  const ch2Detail = s.detail(ch2Node)
  assert.deepEqual(ch2Detail.chronicle?.entries, [
    { text: "The protagonist handed over the brass key on the pier.", turnRefs: [g, t1] },
  ])
  assert.equal(ch2Detail.chronicle?.undreamtTurns, 1) // t2 was not dreamt before chapter close

  // Narrate first turn of Chapter 2: Zone 2 MUST contain <chronicle> as a user message!
  const t3 = (
    await Effect.runPromise(
      outcome(s.perform({ kind: "advance", parent: ch2Node, input: { text: "Check the lock." } })),
    )
  ).id
  const ch2Call = narrateCalls.at(-1)!
  const chronMsg = ch2Call.prompt.find((m) => fakeText(m).includes("<chronicle>"))
  assert.ok(chronMsg, "Zone 2 <chronicle> must be present after boundary: chapter")
  assert.equal(chronMsg.role, "user")
  assert.match(fakeText(chronMsg), /handed over the brass key on the pier/)

  // Prompt Tree previewNarrate at ch2Node must produce the exact same <chronicle> message & trace
  const ch2Path = [] as Turn[]
  for (let id: NodeId | null = ch2Node; id !== null; id = s.log.nodes.get(id)!.parent) {
    ch2Path.unshift(s.log.nodes.get(id)!)
  }
  const preview = previewNarrate({
    facet: "story",
    card: chapterCard,
    rows: {},
    storyId: StoryId.make(1),
    nodeId: ch2Node,
    storyPath: ch2Path,
    branchHead: ch2Node,
    budget: windowBudget({ install: { ceiling: 128_000 } }),
    connection: { format: "openai-compatible", prefill: true, reasoningBack: false },
    input: { text: "Check the lock." },
  })
  const chronTrace = preview.traces.find((tr) => tr.subzone === "chronicle")
  assert.ok(chronTrace, "previewNarrate must emit a chronicle trace in Zone 2")
  assert.equal(chronTrace.zone, "history")
  assert.equal(chronTrace.role, "user")
  assert.equal(preview.messages[chronTrace.index].content, fakeText(chronMsg))

  // Open a `boundary: "reset"` passage -> pre-reset chronicle must be 100% cleared!
  const resetNode = laid(s, { text: "Everything starts over from zero." }, t3, { boundary: "reset" }).node!.id
  assert.equal(s.log.nodes.get(resetNode)!.boundary, "reset")
  assert.equal(s.detail(resetNode).chronicle, undefined)

  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: resetNode, input: { text: "Look around." } })))
  const afterResetPrompt = narrateCalls
    .at(-1)!
    .prompt.map((m) => fakeText(m))
    .join("\n")
  assert.doesNotMatch(afterResetPrompt, /<chronicle>/)
  assert.doesNotMatch(afterResetPrompt, /handed over the brass key/)
})

test("a refused chronicle entry leaves note changes that all hold, and refused notes still fail alone", () => {
  const fresh = [makeTurn(1, 0), makeTurn(2, 1)]
  const path = [makeTurn(0, null, { dreamt: true }), ...fresh]
  const note = { key: "people/alin", summary: "keeps the key", body: "He has the brass key.", turnRefs: [1] }
  const stray = { text: "Cites a turn outside the slice.", turnRefs: [0] }
  const ok = (value: Parameters<typeof validateDreamCommit>[3]) =>
    validateDreamCommit(path, new Map(), new Set(), value, fresh).ok
  assert.equal(ok({ notes: [note], chronicle: [stray] }), true)
  assert.equal(ok({ notes: [note, { ...note, key: "people/bo", turnRefs: [99] }], chronicle: [stray] }), false)
  assert.equal(ok({ chronicle: [stray] }), false)
})

test("a dream's history tools leave the player's notes to the narrator out", () => {
  const { path, evidence } = historyOf([{ id: 1, input: "I wait.", note: "OOC: he is lying", prose: "Rain." }])
  const read = (withoutPlayerNotes: boolean) => {
    const { history } = stageView({ anchorPath: path, evidence, withoutPlayerNotes })
    return JSON.stringify([
      history!.recent(5),
      history!.window(NodeId.make(1)),
      history!.read([NodeId.make(1)]),
      history!.search("lying"),
    ])
  }
  assert.equal(read(false).split("OOC: he is lying").length, 5)
  assert.doesNotMatch(read(true), /OOC|lying/)
  assert.match(read(true), /I wait\..*Rain\./)
})

test("a kept chronicle leaves the scene the same for other background passes, and an edited opening starts without it", async () => {
  const turn = makeTurn(1, 0)
  assert.equal(
    sameScene({ ...turn, chronicle: [{ text: "It rained.", turnRefs: [turn.id] }], dreamt: true }, turn),
    true,
  )

  const s = makeSession({
    card: chat,
    rows: () => ({}),
    model: () => fake(() => ({ text: JSON.stringify({ chronicle: [{ text: "Fog came in.", turnRefs: [0] }] }) })),
  })
  const root = laid(s, { text: "Fog." }).node!.id
  await runAll(s.prepareDream(root, true))
  assert.equal(s.log.nodes.get(root)!.chronicle?.length, 1)
  const edited = committed(s.perform({ kind: "edit", node: root, text: "Clear skies." })).node!.turn
  assert.deepEqual([edited.chronicle, edited.dreamt], [undefined, undefined])
})

test("the inspector shows the chronicle a turn was narrated over, not the next turn's", async () => {
  const scene = "The harbour bell tolls. ".repeat(80) // some 480 tokens
  const chronicles: string[] = []
  const s = makeSession({
    card: { ...chat, theaters: [] },
    rows: () => ({}),
    budget: () => windowBudget({ install: { ceiling: 1200 } }),
    model: () =>
      fake((call): FakeReply => {
        if (isDream(call))
          return { text: JSON.stringify({ chronicle: [{ text: "The ship came in.", turnRefs: [0] }] }) }
        const doc = readStage(call)
        if (doc.phase !== "narrate") return defaultAnswer(doc, { options: [] })
        chronicles.push(call.prompt.some((m) => fakeText(m).includes("<chronicle>")) ? "read" : "none")
        return { text: scene }
      }),
  })
  let head = laid(s, { text: scene }).node!.id
  await runAll(s.prepareDream(head, true))
  for (let i = 0; i < 4; i++) {
    head = (await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: head, input: { text: "On." } })))).id
    assert.equal(s.detail(head).chronicle?.entries.length ? "read" : "none", chronicles.at(-1), `turn ${i + 1}`)
  }
  assert.deepEqual([chronicles[0], chronicles.at(-1)], ["none", "read"])
})

test("P0-1: valid chronicle does not let a failed notes merge commit a partial forget", async () => {
  let dreamReply: unknown = {}
  const bound: Model = fake((call): FakeReply => {
    if (isDream(call)) return { text: JSON.stringify(dreamReply) }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: "Scene prose." } : defaultAnswer(doc, { options: [] })
  })
  const s = makeSession({ card: chat, rows: () => ({}), model: () => bound })
  const r = laid(s, { text: "Opening at the lighthouse." }).node!.id
  committed(s.perform({ kind: "setNote", node: r, key: "A", summary: "Note A", body: "Original A." }))
  committed(s.perform({ kind: "setNote", node: r, key: "B", summary: "Note B", body: "Important B." }))
  const t1 = laid(s, { text: "They meet again at the lighthouse." }, r).node!.id

  // Model attempts to merge B into A, forgets B, but A's turnRef (999) is invalid while chronicle is valid.
  dreamReply = {
    forget: ["B"],
    notes: [{ key: "A", summary: "Merged A+B", body: "Combined content.", turnRefs: [999] }],
    chronicle: [{ text: "They reunited at the lighthouse.", turnRefs: [t1] }],
  }
  await runAll(s.prepareDream(t1, true))

  const anchor = s.log.nodes.get(t1)!
  assert.equal(anchor.dreamt, true)
  assert.equal(anchor.noteOps, undefined)
  assert.deepEqual(anchor.chronicle, [{ text: "They reunited at the lighthouse.", turnRefs: [t1] }])

  const notes = makeNoteFold()([s.log.nodes.get(r)!, anchor])
  assert.equal(notes.has("A"), true)
  assert.equal(notes.has("B"), true)
  assert.equal(notes.get("A")!.summary, "Note A")
  assert.equal(notes.get("B")!.summary, "Note B")
})

test("P1-8: duplicate identical (turnRefs, text) chronicle entries from re-dreaming an ancestor are deduplicated", () => {
  const t0 = makeTurn(0, null, {
    dreamt: true,
    chronicle: [{ text: "Met at the pier.", turnRefs: [NodeId.make(0)] }],
  })
  const t1 = makeTurn(1, 0, {
    dreamt: true,
    chronicle: [
      { text: "Met at the pier.", turnRefs: [NodeId.make(0)] },
      { text: "Swore an oath by the lantern.", turnRefs: [NodeId.make(0)] },
    ],
  })
  const t2 = makeTurn(2, 1, { boundary: "chapter" })
  const proj = projectChronicle([t0, t1, t2], new Set([NodeId.make(2)]), new Set())
  assert.deepEqual(proj.entries, [
    { text: "Met at the pier.", turnRefs: [NodeId.make(0)] },
    { text: "Swore an oath by the lantern.", turnRefs: [NodeId.make(0)] },
  ])
})

test("P1-2: late-arriving Dream on a parent node does not leak into an earlier turn's Inspector detail()", async () => {
  const s = makeSession({
    card: { ...chat, theaters: [] },
    rows: () => ({}),
    model: () =>
      fake((call): FakeReply => {
        if (isDream(call))
          return { text: JSON.stringify({ chronicle: [{ text: "Late dream chronicle.", turnRefs: [0] }] }) }
        const doc = readStage(call)
        return doc.phase === "narrate" ? { text: "New chapter prose." } : defaultAnswer(doc, { options: [] })
      }),
  })
  const r = laid(s, { text: "Chapter 1 scene." }).node!.id
  const ch2 = laid(s, { text: "Chapter 2 opens." }, r, { boundary: "chapter" }).node!.id
  // Narrate turn t2 BEFORE dreaming r: narrate call had NO <chronicle>
  const t2 = (
    await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: ch2, input: { text: "Look around." } })))
  ).id
  assert.equal(s.detail(t2).chronicle, undefined)

  // Now Dream lands late on r (parent of ch2)
  await runAll(s.prepareDream(r, true))
  assert.equal(s.log.nodes.get(r)!.chronicle?.length, 1)

  // Inspecting t2 must STILL show no chronicle, because t2's narrate call never received it
  assert.equal(s.detail(t2).chronicle, undefined)
})
