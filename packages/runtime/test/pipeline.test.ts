import { committed, laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import { Arbitrary, Cause, Effect, Exit, Schema, Stream } from "effect"
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { fake, fakeDecision, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { makeSession, outcome, type Event, type Phase, type Turn } from "../src/session.ts"
import { prose, textOf } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { chat, full, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
const card = {
  ...full,
  lore: full.lore.map((e) => (e.id === "secret" ? { ...e, offer: { all: [] } } : e)),
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" as const }],
  passages: [{ when: { all: [] }, note: "次日。", boundary: "chapter" as const }],
}
const FIRST = "第一稿：不是这样而是那样。".repeat(24)
const canned = { options: ["A", "B", "C", "D"] }

/** The stages a fault can be put in, and the three faults a model can give: a failed call, no model, a broken
 *  connection. The narrator always answers. */
const STAGES = ["lookup", "polish", "record", "theater", "passage"] as const
type Faulted = (typeof STAGES)[number]
const Fault = Schema.Literals(["none", "call", "no-model", "connection"])
type Fault = typeof Fault.Type

const isPassageCall = (o: FakeCall) => JSON.stringify(o.prompt).includes("次日。")
/** Which of the faulted stages a record-phase call is: the settlement or a theater. */
const recordKind = (o: FakeCall): Faulted => (readStage(o).asked.length > 0 ? "theater" : "record")

const scripted = (faults: Partial<Record<Faulted, Fault>>) => {
  const replyOf = (o: FakeCall): FakeReply => {
    const d = readStage(o)
    if (d.phase === "narrate") return { text: FIRST }
    return defaultAnswer(d, canned)
  }
  const failsHere = (o: FakeCall) => {
    const d = readStage(o)
    if (isPassageCall(o)) return faults.passage !== undefined && faults.passage !== "none"
    const stage =
      d.phase === "record" ? recordKind(o) : d.phase === "narrate" || d.phase === "direct" ? undefined : d.phase
    const fault = stage && faults[stage]
    // the record-phase stages share one model, so every fault of theirs goes in as a failed call
    return fault === "call" || (d.phase === "record" && fault !== undefined && fault !== "none")
  }
  const model = fake((o) => {
    if (failsHere(o)) throw new Error("upstream refused")
    return replyOf(o)
  })
  // a missing model or a broken connection fails where the stage resolves its model (session.ts `configured`)
  const resolving = (phase: Phase) => {
    const stage = phase === "narrate" || phase === "record" || phase === "direct" ? undefined : phase
    const fault = stage && faults[stage]
    if (fault === "no-model") throw new NoModel()
    if (fault === "connection") throw new ConnectionError({ code: "provider-no-key", message: "no key" })
    return model
  }
  return resolving
}

const run = async (faults: Partial<Record<Faulted, Fault>>) => {
  const written: string[] = []
  const S = makeSession({
    card,
    rows: () => recordingPlayer,
    model: scripted(faults),
    store: { read: () => undefined, write: (_c, log) => void written.push(JSON.stringify(Log.snapshot(log))) },
  })
  const root = laid(S, card.greetings[0]).node!
  const events: Event[] = []
  const exit = await Effect.runPromiseExit(
    Stream.runForEach(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } }), (e) =>
      Effect.sync(() => void events.push(e)),
    ),
  )
  return { S, root, events, exit, written }
}

/** The turn's own nodes under `root`: versions made under this parent. */
const versions = (S: ReturnType<typeof makeSession>, root: Turn["id"]) =>
  [...S.log.nodes.values()].filter((t) => t.parent === root)

const faultArb = Arbitrary.schema(Fault)
const faultsArb = Arbitrary.all(
  Object.fromEntries(STAGES.map((s) => [s, faultArb])) as Record<Faulted, typeof faultArb>,
)

it.effect.prop(
  "whatever stages after the prose fail, the node lands with every word, its outcomes say so, and nothing is left pending",
  { faults: faultsArb },
  ({ faults }) =>
    Effect.promise(async () => {
      const { S, root, exit, written } = await run(faults)
      const on = (s: Faulted) => faults[s] !== "none"
      assert.ok(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "")
      // the turn's node is written pending before its first call; the run leaves no node so
      assert.ok(written.some((snapshot) => snapshot.includes('"pending"')))
      assert.ok(!written.at(-1)!.includes('"pending"'), String(written.at(-1)))
      const [turn, ...siblings] = versions(S, root.id)
      assert.deepEqual(siblings, [])
      assert.equal(textOf(turn.reply), FIRST)
      if (on("lookup")) assert.equal(turn.stages?.lookup?.status, "failed")
      assert.ok(turn.deliveries.length)
      for (const stage of ["lookup", "polish"] as const) {
        const failed = turn.stages?.[stage]
        if (faults[stage] === "no-model") assert.equal(failed?.code, "no-model")
        if (faults[stage] === "connection") assert.equal(failed?.code, "provider-no-key")
      }
      if (on("polish")) assert.equal(turn.stages?.polish?.status, "failed")
      else assert.notEqual(turn.stages?.polish?.status, "failed")
      assert.equal(turn.stages?.record?.status, on("record") ? "failed" : "committed")
      if (on("theater")) assert.deepEqual(turn.stages?.theater?.failedProducts, ["options"])
      else assert.deepEqual(turn.theaters.options, canned.options)
      // a passage opens only on a committed record; its node, once written, commits the passage, and its prose failing
      // is that node's own outcome
      const child = [...S.log.nodes.values()].find((t) => t.parent === turn.id)
      if (on("record")) assert.deepEqual([turn.stages?.passage, child], [undefined, undefined])
      else
        assert.deepEqual(
          [turn.stages?.passage?.status, child?.passage, child?.proseStatus],
          ["committed", true, on("passage") ? "failed" : "generated"],
        )
    }),
  { arbitrary: { runs: 60 } },
)

test("Stop during polish keeps the narrated node and starts no settlement calls", async () => {
  const stop = makeSignal()
  const called: Phase[] = []
  const model = fake((o) => {
    const d = readStage(o)
    called.push(d.phase)
    if (d.phase === "narrate") return { text: FIRST }
    if (d.phase === "polish") stop.send({ kind: "stop" })
    return defaultAnswer(d, canned)
  })
  const S = makeSession({ card, rows: () => recordingPlayer, model: () => model })
  const root = laid(S, card.greetings[0]).node!
  await Effect.runPromise(
    Stream.runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "我拔剑。" } }, stop.signal)),
  )
  const [turn, ...siblings] = versions(S, root.id)
  assert.deepEqual(siblings, [])
  assert.deepEqual([prose(turn), turn.proseStatus, turn.stages?.record], [FIRST, "generated", undefined])
  assert.equal(called.at(-1), "polish")
})

test("an edit lands the player's prose first, whatever the models do after, on its original's lookup alone", async () => {
  const S0 = makeSession({ card, rows: () => recordingPlayer, model: scripted({}) })
  const opening = laid(S0, card.greetings[0]).node!
  await Effect.runPromise(outcome(S0.perform({ kind: "advance", parent: opening.id, input: { text: "我拔剑。" } })))
  const t = versions(S0, opening.id).at(-1)!
  assert.ok(t.stages !== undefined)
  // every model gone: the edit's record fails, the player's words stand on a fresh sibling
  const dead = makeSession({
    card,
    rows: () => recordingPlayer,
    model: () => {
      throw new NoModel()
    },
    store: { read: () => Log.snapshot(S0.log), write: () => undefined },
  })
  for (const target of [t.id, opening.id]) {
    const text = `玩家改写的正文 ${target}。`
    const exit = await Effect.runPromiseExit(Stream.runDrain(dead.perform({ kind: "edit", node: target, text })))
    assert.ok(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "")
    const edited = dead.log.nodes.get(dead.log.head!)!
    assert.deepEqual([edited.sibling, prose(edited), edited.polished], ["edit", text, undefined])
    // nothing of the version it was made from but its lookup, settled (what it landed, read with no call; a
    // greeting's edit is a greeting, with none): no narration or polish outcome, no raw prose; the rest is this
    // edit's own (its record and theaters, failed with no model)
    assert.deepEqual(edited.stages?.lookup, target === t.id ? { status: "committed" } : undefined)
    for (const kept of ["narrate", "polish", "passage"] as const) assert.equal(edited.stages?.[kept], undefined, kept)
    if (target === t.id) {
      assert.equal(edited.stages?.record?.status, "failed")
    }
  }
})

test("a guard uses paragraph polish and preserves the narrator's single streamed draft", async () => {
  const rule = "The lantern stays lit."
  const raw = "The lantern went dark.\n\nThe room was still."
  const model = fake((o) => {
    const d = readStage(o)
    if (d.phase === "narrate") {
      assert.ok(!o.prompt.some((m) => fakeText(m).includes(rule)))
      return { text: raw }
    }
    assert.equal(d.phase, "polish")
    assert.ok(o.prompt.some((m) => fakeText(m).includes(rule)))
    assert.deepEqual(d.targets, [["hit-1", "The lantern went dark."]])
    return { text: JSON.stringify({ "hit-1": "The lantern flickered." }) }
  })
  const S = makeSession({
    card: { ...chat, state: undefined, theaters: [], guard: [rule] },
    rows: () => ({}),
    model: () => model,
    decision: () =>
      fakeDecision(() => ({
        j0_p0: { type: "boolean", probability: 0.99 },
        j0_p1: { type: "boolean", probability: 0.01 },
      })),
  })
  const node = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: null, input: { text: "open the door" } })),
  )
  assert.deepEqual(
    [S.log.nodes.size, textOf(node.reply), prose(node)],
    [1, raw, "The lantern flickered.\n\nThe room was still."],
  )
})

test("a successful rerecord invalidates machine motifs; a failed one keeps them", async () => {
  let quiet = false
  let broken = false
  const S = makeSession({
    card: chat,
    rows: () => recordingPlayer,
    // with no polish draft to compare, motifs need a decision model
    decision: () => fakeDecision(() => ({})),
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase === "record" && broken) throw new Error("record unavailable")
        if (d.phase === "direct") return { text: quiet ? "{}" : JSON.stringify({ motifs: ["Repeated brass bells"] }) }
        return defaultAnswer(d, canned)
      }),
  })
  const root = laid(S, { text: "A guard." }).node!
  const first = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: root.id, input: { text: "approach" } })),
  )
  const node = await Effect.runPromise(
    outcome(S.perform({ kind: "advance", parent: first.id, input: { text: "ring the bell" } })),
  )
  const prepare = () => Effect.runPromise(Stream.runDrain(S.prepareMotifs(node.id, () => true)!))
  const rerecord = () =>
    Effect.runPromise(Stream.runDrain(S.perform({ kind: "runStage", node: node.id, stage: "record" })))
  const snapshot = () => S.log.nodes.get(node.id)!
  await prepare()
  assert.deepEqual(snapshot().motifs, ["Repeated brass bells"])
  broken = true
  await assert.rejects(rerecord(), /record unavailable/)
  assert.deepEqual(snapshot().motifs, ["Repeated brass bells"])
  broken = false
  quiet = true
  await rerecord()
  assert.equal(snapshot().motifs, undefined)
  await prepare()
  assert.equal(snapshot().motifs, undefined)
})

test("sleep-time motifs belong to this prose window and only reach the next turn's polish", async () => {
  const motif = "Manuscript review: water compared with tarnished silver."
  let scene = ""
  const prompts: { phase: Phase; text: string; review: boolean }[] = []
  const model = fake((call) => {
    const d = readStage(call)
    const text = call.prompt.map(fakeText).join("\n")
    const review = Object.hasOwn(d.schemas ?? {}, "motifs")
    prompts.push({ phase: d.phase, text, review })
    if (d.phase === "direct" && review && text.includes("follow the river"))
      return { text: JSON.stringify({ motifs: [` ${motif} `, "", motif] }) }
    // each scene's prose names its action: the motifs pass reads prose alone
    if (d.phase === "narrate") return { text: `${FIRST}${scene}` }
    // polish rewrites its targets, so each turn keeps a second take for motifs to compare against
    if (d.phase === "polish")
      return { text: JSON.stringify(Object.fromEntries(d.targets.map(([id]) => [id, "改过的一句。"]))) }
    return defaultAnswer(d)
  })
  const S = makeSession({
    card: {
      ...chat,
      lexicon: card.lexicon,
      theaters: [],
      passages: [{ when: { path: "hp", is: 10 }, boundary: "chapter", note: "Start a new passage." }],
    },
    model: () => model,
    rows: () => ({}),
  })
  const act = (parent: Turn["id"], text: string) => {
    scene = text
    return Effect.runPromise(outcome(S.perform({ kind: "advance", parent: parent, input: { text } })))
  }
  const prepare = async (node: Turn) => {
    const start = prompts.length
    const events = await Effect.runPromise(Stream.runCollect(S.prepareMotifs(node.id, () => true)!))
    assert.deepEqual(
      prompts.slice(start).map((p) => p.phase),
      ["direct"],
    )
    return { request: prompts.at(-1)!, changed: events.some((e) => e.kind === "change") }
  }

  const blank = laid(S, { text: "" }).node!
  const first = await act(blank.id, "wake up")
  const second = await act(first.id, "walk outside")
  // two scenes are not yet a pattern: nothing is asked
  assert.equal(
    S.prepareMotifs(second.id, () => true),
    undefined,
  )

  const river = await act(second.id, "follow the river")
  const woods = await act(second.id, "walk into the woods")
  const offstage = await prepare(river)
  assert.equal(offstage.request.review, true)
  assert.doesNotMatch(offstage.request.text, /walk into the woods/)
  assert.equal(offstage.changed, true)
  assert.deepEqual(S.log.nodes.get(river.id)?.motifs, [motif])
  assert.ok(!Object.hasOwn(S.detail(river.id), "motifs"))
  assert.ok(!Object.hasOwn(S.timelineNode(river.id), "motifs"))
  const quiet = await prepare(woods)
  assert.equal(quiet.request.review, true)
  assert.doesNotMatch(quiet.request.text, /follow the river/)
  assert.equal(quiet.changed, false)
  assert.equal(S.log.nodes.get(woods.id)?.motifs, undefined)

  for (const parent of [woods, river]) {
    prompts.length = 0
    const child = await act(parent.id, "look around")
    assert.deepEqual(
      prompts.map((p) => p.phase),
      ["narrate", "polish", "record"],
    )
    assert.equal(prompts[0].text.includes(motif), parent === river)
    assert.equal(prompts[1].text.includes(motif), parent === river)
    if (parent === river) {
      await prepare(child)
      assert.deepEqual(S.log.nodes.get(child.id)?.motifs, [motif])
      committed(S.perform({ kind: "setField", node: child.id, patches: [{ op: "replace", path: "/hp", value: 10 }] }))
      prompts.length = 0
      const opening = await Effect.runPromise(
        outcome(S.perform({ kind: "runStage", node: child.id, stage: "passage" })),
      )
      assert.equal(opening.boundary, "chapter")
      assert.ok(prompts.some((p) => p.phase === "polish"))
      assert.ok(prompts.every((p) => !p.text.includes(motif)))
      // a new passage starts a new prose window: the old scenes count for nothing
      assert.equal(
        S.prepareMotifs(opening.id, () => true),
        undefined,
      )
    }
  }
})
