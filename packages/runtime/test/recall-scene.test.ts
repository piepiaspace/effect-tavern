import { storyInvocation } from "../src/story-agents.ts"
// The recall loop (#350 part one, FR-5): recall reads the scene the turn stands in, its own steps' narrative included,
// so a reunion on an old pier recalls the promise made there when the player only says "go on", and a turn with no line
// whose action walks onto that pier recalls it too; the decision model is shown the scene only when a judge or a note
// reads it, and whatever leaves its pass unsettled (a refusal, a cooldown, a plain error) is handed to the lookup model.
import { laid } from "../support/perform.ts"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { it } from "@effect/vitest"
import { fake, fakeDecision, fakeText, ModelError, type BoundDecision, type FakeCall } from "@effect-tavern/provider"
import { Effect, Exit, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import { compileLookup, lookupDocument, lookupOp, LookupInput } from "../src/capabilities/lookup.ts"
import { routed } from "../src/capabilities/router.ts"
import type { NodeId } from "../src/ids.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { defaultAnswer, readStage, safetyBlocked } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const NOTE_ASK = "结合 <scene>"
const DOCK = "暮色里，旧码头的木桩还在，她就站在当年分别的那一头。"
const PROMISE = {
  key: "承诺/旧码头",
  summary: "十年前约好在旧码头重逢",
  text: "临别时你答应过她：十年后的今天，回旧码头来接她。",
  turnRefs: [1], // a turn the history handed in no longer holds: the note is dormant
}
const PIER = "她踏上十年前分别的旧栈桥。"
const SLEEVE = {
  key: "信物/旧栈桥",
  summary: "旧栈桥边她留下的袖扣",
  text: "分别那天她在旧栈桥边把一枚袖扣塞进你手里。",
  turnRefs: [1],
}
const lore = (id: string, judge?: string): Card["lore"][number] => ({
  id,
  title: `${id} title`,
  layers: [`${id} body`],
  unlock: { all: [] },
  offer: { any: [] },
  ...(judge && { judge }),
})
const bare: Card = { ...chat, lore: [], theaters: [] }
const said = (call: FakeCall) => call.prompt.map(fakeText).join("\n")

/** A native decision model that recalls a note only when its question is the note's own (NOTE_ASK) and the state shows
 *  where the scene stands; every pass it is sent is kept. */
const sceneReader = (mark: string, key: string) => {
  const sent: { state: string; questions: string[] }[] = []
  const decision = fakeDecision(({ state: raw, questions }) => {
    const state = typeof raw === "string" ? raw : JSON.stringify(raw)
    const qs = Object.values(questions).map((q) => q.instructions)
    sent.push({ state, questions: qs })
    return Object.fromEntries(
      Object.keys(questions).map((k, i) => [
        k,
        {
          type: "boolean" as const,
          probability: qs[i].startsWith(NOTE_ASK) && qs[i].includes(key) && state.includes(mark) ? 0.9 : 0.05,
        },
      ]),
    )
  })
  return { sent, decision }
}
/** A lookup model that must not be asked. */
const silent = () => {
  const asked: FakeCall[] = []
  return { asked, model: fake((o) => (asked.push(o), { text: JSON.stringify({ deliver: [] }) })) }
}

it.effect("a reunion on the old dock recalls the promise made there when the player only says to go on", () =>
  Effect.gen(function* () {
    const { sent, decision } = sceneReader("旧码头", PROMISE.key)
    const llm = silent()
    const out = yield* routed(
      lookupOp.run(
        {
          card: bare,
          turns: [{ id: 7, input: "我回到港口。", prose: DOCK }],
          notes: [PROMISE],
          input: { text: "继续" },
        },
        IN_PROCESS,
      ),
      { model: llm.model, decision },
    )
    assert.deepEqual(out.recalledNotes, [{ key: PROMISE.key, summary: PROMISE.summary, text: PROMISE.text }])
    assert.equal(llm.asked.length, 0, "the decision model settles it")
    assert.equal(sent.length, 1)
    // the note is asked about the scene and the line together, and the scene is shown
    assert.ok(sent[0].questions[0].startsWith(NOTE_ASK))
    assert.ok(sent[0].state.includes(`<scene>\n${DOCK}`) && sent[0].state.includes("<input>\n继续"), sent[0].state)
  }),
)

it.effect("with no decision model the lookup model reads the dock scene and is told a note may follow the scene", () =>
  Effect.gen(function* () {
    let doc = ""
    const model = fake((o) => {
      doc ||= said(o)
      return { text: JSON.stringify({ deliver: [], recallNotes: [PROMISE.key] }) }
    })
    const out = yield* routed(
      lookupOp.run(
        {
          card: bare,
          turns: [{ id: 7, input: "我回到港口。", prose: DOCK }],
          notes: [PROMISE],
          input: { text: "继续" },
          execution: "direct",
        },
        IN_PROCESS,
      ),
      { model },
    )
    assert.deepEqual(
      out.recalledNotes.map((n) => n.key),
      [PROMISE.key],
    )
    assert.match(doc, /<recent_scenes>[\s\S]*暮色里，旧码头的木桩还在[\s\S]*<\/recent_scenes>/)
    assert.ok(doc.includes("a dormant note in <notes> when it helps interpret the current scene or input"), doc)
  }),
)

it.effect("a turn with no line whose own step walks onto the old pier recalls what was left there", () =>
  Effect.gen(function* () {
    const { sent, decision } = sceneReader("旧栈桥", SLEEVE.key)
    const llm = silent()
    const turns = [{ id: 7, input: "我们在旅馆歇下。", prose: "旅馆的灯昏黄。" }]
    const out = yield* routed(
      lookupOp.run({ card: bare, turns, notes: [SLEEVE], input: { text: "" }, turnNarrative: [PIER] }, IN_PROCESS),
      { model: llm.model, decision },
    )
    assert.deepEqual(
      out.recalledNotes.map((n) => n.key),
      [SLEEVE.key],
    )
    assert.equal(llm.asked.length, 0)
    // the last scene, then what the turn's own step told; no line, so no <input>
    const { state } = sent[0]
    assert.ok(state.indexOf("旅馆的灯昏黄。") < state.indexOf(`<world_interlude>\n${PIER}`), state)
    assert.ok(!state.includes("<input>"))

    // no line and nothing told (or only blank lines): a purely internal step asks no model, a dormant note or not
    sent.length = 0
    yield* Effect.forEach([undefined, ["  "]], (turnNarrative) =>
      routed(
        lookupOp.run(
          {
            card: bare,
            turns,
            notes: [SLEEVE],
            input: { text: "" },
            ...(turnNarrative && { turnNarrative }),
          },
          IN_PROCESS,
        ),
        { model: llm.model, decision },
      ).pipe(Effect.map((none) => assert.deepEqual(none.recalledNotes, []))),
    )
    assert.deepEqual([sent.length, llm.asked.length], [0, 0])
  }),
)

it.effect("with no line, what the turn told wakes a judged entry or a note, never a plain entry", () =>
  Effect.gen(function* () {
    const { sent, decision } = sceneReader("旧栈桥", "none")
    const llm = silent()
    const run = (card: Card) =>
      routed(
        lookupOp.run(
          {
            card,
            turns: [{ id: 7, input: "我们在旅馆歇下。", prose: "旅馆的灯昏黄。" }],
            input: { text: "" },
            turnNarrative: [PIER],
          },
          IN_PROCESS,
        ),
        { model: llm.model, decision },
      )
    // plain entries alone are asked whether the line names them, and there is no line: nothing is asked
    yield* run({ ...bare, lore: [lore("a"), lore("b")] })
    assert.deepEqual([sent.length, llm.asked.length], [0, 0])
    // a judged entry reads the scene: it alone is asked, the scene shown, and the plain one is left out
    yield* run({ ...bare, lore: [lore("a"), lore("j", "她回到了旧地")] })
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].questions, [
      "依据 <scene> 与本轮 <input>（若有），针对下面这项资料，判断所附的判据问题是否成立？\n资料：j title\n判据：她回到了旧地",
    ])
    assert.ok(sent[0].state.includes(PIER))
  }),
)

it.effect("after a boundary recall reads what the turn told alone, never the scene before it", () =>
  Effect.gen(function* () {
    const wire = fake(() => ({ text: "" }))
    const read = yield* routed(
      compileLookup({
        card: bare,
        turns: [{ id: 7, input: "我们在旅馆歇下。", prose: "旅馆的灯昏黄。" }],
        notes: [SLEEVE],
        input: { text: "" },
      }),
      { model: wire },
    )
    const text = (turnNarrative?: readonly string[]) => {
      const doc = lookupDocument({ ...read, boundary: "chapter", ...(turnNarrative && { turnNarrative }) }, false)
      return doc
        ? JSON.stringify(
            doc(wire, storyInvocation({ hat: () => undefined }, "lookup", wire, { execution: "direct" }).invocation),
          )
        : "null"
    }
    const doc = text([PIER])
    assert.ok(doc.includes(PIER) && doc.includes("<recent_scenes>"), doc)
    assert.ok(!doc.includes("旅馆的灯昏黄"))
    // nothing told and no line: no document, no call
    assert.equal(text(), "null")
  }),
)

/** A story whose card walks: an act tells where it went. Its first turn leaves a note; a boundary puts it out of the
 *  window. */
const walking = (decision: BoundDecision) => {
  const narrate: string[] = []
  const S = makeSession({
    card: {
      ...bare,
      logic: `export function act(state, action) { return { state, narrative: ${JSON.stringify(PIER)} } }`,
    },
    rows: () => ({}),
    preparePure: bunPreparePure,
    decision: () => decision,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase === "narrate") narrate.push(said(o))
        return d.phase === "narrate" ? { text: "风从栈桥那头吹来。" } : defaultAnswer(d, { options: [] })
      }),
  })
  return { S, narrate }
}

it.effect(
  "in a story, a step with no line recalls by its act's narrative, by facts the command set down, by prose it set down",
  () =>
    Effect.gen(function* () {
      const { sent, decision } = sceneReader("旧栈桥", SLEEVE.key)
      const { S, narrate } = walking(decision)
      const root = laid(S, { text: "开局。" }).node!.id
      const t1 = (yield* outcome(S.perform({ kind: "advance", parent: root, input: { text: "收下袖扣。" } }))).id
      yield* Stream.runDrain(
        S.perform({ kind: "setNote", node: t1, key: SLEEVE.key, summary: SLEEVE.summary, body: SLEEVE.text }),
      )
      const ch2 = laid(S, { text: "十年后。" }, t1, { boundary: "chapter" }).node!.id

      const walked = yield* outcome(S.perform({ kind: "advance", parent: ch2, action: { type: "walk" } }))
      assert.deepEqual(
        walked.recalledNotes?.map((n) => n.key),
        [SLEEVE.key],
      )
      assert.ok(sent.at(-1)!.state.includes(`<world_interlude>\n${PIER}`))
      assert.match(narrate.at(-1)!, /<recalled_context>[\s\S]*袖扣塞进你手里[\s\S]*<\/recalled_context>/)

      // the facts a command sets down are the turn's own too, while no prose of its own stands for them: recall reads
      // them, and so does the narrator, whose prose then stands for them
      const set = yield* outcome(S.perform({ kind: "advance", parent: ch2, facts: PIER }))
      assert.deepEqual(
        set.recalledNotes?.map((n) => n.key),
        [SLEEVE.key],
      )
      assert.ok(sent.at(-1)!.state.includes(`<world_interlude>\n${PIER}`))
      assert.ok(narrate.at(-1)!.includes(PIER), "the narrator writes knowing the facts set down")

      // prose the command sets down is the scene the turn already is: a lookup it asks for reads it, the line beside it
      const walkedOn = "她独自走上旧栈桥，木板在脚下吱呀作响。"
      const supplied = yield* outcome(
        S.perform({ kind: "advance", parent: ch2, prose: walkedOn, stages: { lookup: true } }),
      )
      assert.deepEqual(
        supplied.recalledNotes?.map((n) => n.key),
        [SLEEVE.key],
      )
      assert.ok(sent.at(-1)!.state.includes(walkedOn), sent.at(-1)!.state)
      assert.ok(!sent.at(-1)!.state.includes("十年后。"), "the turn's own prose is the newest scene")

      // with no note to bring back and no judged entry, the same step asks nothing
      const before = sent.length
      yield* outcome(S.perform({ kind: "advance", parent: root, action: { type: "walk" } }))
      assert.equal(sent.length, before)
    }),
)

/** A story whose native decision fails as `fail` says, its lookup model counting the turns handed to it. */
const failing = (card: Partial<Card>, fail: () => ModelError) => {
  const at = { sent: 0, lookup: 0 }
  const decision: BoundDecision = {
    modelId: "m",
    connection: "one",
    decide: () => {
      at.sent++
      return Effect.fail(fail())
    },
  }
  const S = makeSession({
    card: { ...bare, ...card },
    rows: () => ({}),
    decision: () => decision,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase === "lookup") at.lookup++
        return defaultAnswer(d, { options: [] })
      }),
  })
  const turn = async (parent: NodeId) => {
    at.sent = at.lookup = 0
    const rows: [string, unknown][] = []
    const node = await Effect.runPromise(
      outcome(
        S.perform({ kind: "advance", parent, input: { text: "去码头" } }).pipe(
          Stream.tap((e: Event) =>
            Effect.sync(() => {
              if (e.kind === "call" && e.via) rows.push([e.phase, (e.out as { error?: string }).error])
            }),
          ),
        ),
      ),
    )
    return { id: node.id, sent: at.sent, lookup: at.lookup, rows }
  }
  return { turn, root: laid(S, { text: "黄昏。" }).node!.id }
}
const badRequest = () =>
  new ModelError({
    message: "Bad Request",
    cause: new Error("bad request"),
    fault: { code: "upstream", status: 400, message: "Bad Request", body: JSON.stringify({ error: { code: 400 } }) },
  })

it.effect("a refused or cooling decision pass hands the lookup to its model", () =>
  Effect.promise(async () => {
    const { turn, root } = failing({ lore: [lore("j", "到了码头")] }, safetyBlocked)
    const one = await turn(root)
    const two = await turn(one.id)
    assert.deepEqual(
      [one, two].map((t) => [t.sent, t.lookup, t.rows]),
      [
        [1, 1, [["lookup", "blocked:safety"]]],
        [1, 1, [["lookup", "blocked:safety"]]],
      ],
    )
    // the branch cools down: the pass is not sent, and the lookup model still chooses
    const three = await turn(two.id)
    assert.deepEqual([three.sent, three.lookup, three.rows], [0, 1, [["lookup", "backoff:blocked"]]])
  }),
)

it.effect("a plain error is not a refusal: the lookup goes to its model and the branch never cools down", () =>
  Effect.promise(async () => {
    const { turn, root } = failing({ lore: [lore("j", "到了码头")] }, badRequest)
    let at = root
    for (let i = 0; i < 4; i++) {
      const t = await turn(at)
      assert.deepEqual([t.sent, t.lookup, t.rows], [1, 1, [["lookup", "Bad Request"]]])
      at = t.id
    }
  }),
)

it.effect(
  "a lookup under the caller's budget cuts the window as a story would: a note whose turn it cut is dormant",
  () =>
    Effect.gen(function* () {
      const { sent, decision } = sceneReader("旧码头", PROMISE.key)
      const llm = silent()
      const long = "雾气沉沉，潮水一次次拍上岸边的石阶。".repeat(40)
      const turns = [
        { id: 1, input: "我们在码头分别。", prose: long },
        { id: 2, input: "十年过去。", prose: long },
        { id: 7, input: "我回到港口。", prose: DOCK },
      ]
      const run = (budget?: { ceiling: number | null }) =>
        routed(
          lookupOp.run(
            { card: bare, turns, notes: [PROMISE], input: { text: "继续" }, ...(budget && { budget }) },
            IN_PROCESS,
          ),
          { model: llm.model, decision },
        )
      // no budget, or no ceiling: the whole history is the window, and the note's turn is in it
      yield* Effect.forEach([undefined, { ceiling: null }], (budget) =>
        run(budget).pipe(Effect.map((none) => assert.deepEqual(none.recalledNotes, []))),
      )
      assert.equal(sent.length, 0, "nothing dormant, nothing to ask")
      // a ceiling that keeps the last turn alone: the note's turn has left the window, and the reunion recalls it
      const out = yield* run({ ceiling: 200 })
      assert.deepEqual(
        out.recalledNotes.map((n) => n.key),
        [PROMISE.key],
      )
      assert.ok(sent[0].questions[0].startsWith(NOTE_ASK))
      // a ceiling is a count of tokens or none: one a story could not hold does not decode
      for (const ceiling of [0, -1, 1.5, Number.POSITIVE_INFINITY])
        assert.ok(
          Exit.isFailure(
            Schema.decodeUnknownExit(LookupInput)({ card: bare, input: { text: "" }, budget: { ceiling } }),
          ),
        )
    }),
)
