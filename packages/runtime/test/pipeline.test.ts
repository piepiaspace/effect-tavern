import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import { Arbitrary, Cause, Effect, Exit, Schema, Stream } from "effect"
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { fake, fakeDecision, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { makeSession, outcome, type Event, type Phase, type Turn } from "../src/session.ts"
import { prose } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { view } from "../src/view.ts"
import { chat, full, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
const card = {
  ...full,
  director: true,
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)),
  lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" as const }],
  passages: [{ when: { all: [] }, note: "次日。", boundary: true }],
}
const FIRST = "第一稿：不是这样而是那样。".repeat(24)
const canned = { options: ["A", "B", "C", "D"] }

/** The stages a fault can be put in, and the three faults a model can give: a failed call, no model, a broken
 *  connection. The narrator always answers. */
const STAGES = ["lookup", "direct", "polish", "record", "theater", "passage"] as const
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
    const stage = d.phase === "record" ? recordKind(o) : d.phase === "narrate" ? undefined : d.phase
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
    const stage = phase === "narrate" || phase === "record" ? undefined : phase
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
  const root = S.greet(card.greetings[0]).node!
  const events: Event[] = []
  const exit = await Effect.runPromiseExit(
    Stream.runForEach(S.act(root.id, { text: "我拔剑。" }), (e) => Effect.sync(() => void events.push(e))),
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
  "whatever stages after the prose fail, the node lands with every word, its outcomes say so, and nothing is pending",
  { faults: faultsArb },
  ({ faults }) =>
    Effect.promise(async () => {
      const { S, root, exit, written } = await run(faults)
      const on = (s: Faulted) => faults[s] !== "none"
      assert.ok(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "")
      for (const snapshot of written) assert.ok(!snapshot.includes('"pending"'), snapshot)
      const [turn, ...siblings] = versions(S, root.id)
      assert.deepEqual(siblings, [])
      assert.equal(turn.rawProse ?? prose(turn), FIRST)
      if (on("lookup")) assert.equal(turn.stages?.lookup?.status, "failed")
      assert.ok(turn.deliveries.length)
      if (on("lookup")) assert.deepEqual(turn.stages?.direct, turn.stages?.lookup)
      else assert.equal(turn.stages?.direct, undefined)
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
      // a passage opens only on a committed record; a failed one is the passage's outcome on the turn's node
      const child = [...S.log.nodes.values()].find((t) => t.parent === turn.id)
      if (on("record")) assert.deepEqual([turn.stages?.passage, child], [undefined, undefined])
      else if (on("passage")) assert.deepEqual([turn.stages?.passage?.status, child], ["failed", undefined])
      else assert.deepEqual([turn.stages?.passage?.status, child?.passage], ["committed", true])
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
  const root = S.greet(card.greetings[0]).node!
  await Effect.runPromise(Stream.runDrain(S.act(root.id, { text: "我拔剑。" }, stop.signal)))
  const [turn, ...siblings] = versions(S, root.id)
  assert.deepEqual(siblings, [])
  assert.deepEqual([prose(turn), turn.end, turn.stages?.record], [FIRST, "end", undefined])
  assert.equal(called.at(-1), "polish")
})

test("an edit lands the player's prose first, whatever the models do after, with no stages or polish of the old", async () => {
  const S0 = makeSession({ card, rows: () => recordingPlayer, model: scripted({}) })
  const opening = S0.greet(card.greetings[0]).node!
  await Effect.runPromise(outcome(S0.act(opening.id, { text: "我拔剑。" })))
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
    const exit = await Effect.runPromiseExit(Stream.runDrain(dead.edit(target, { text })))
    assert.ok(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "")
    const edited = dead.log.nodes.get(dead.log.head!)!
    assert.deepEqual([edited.sibling, prose(edited), edited.rawProse], ["edit", text, undefined])
    // nothing of the version it was made from: no lookup, direction, narration or polish outcome, no raw prose; what is
    // there is this edit's own (its record and theaters, failed with no model)
    for (const kept of ["lookup", "direct", "narrate", "polish", "passage"] as const)
      assert.equal(edited.stages?.[kept], undefined, kept)
    if (target === t.id) {
      assert.equal(edited.stages?.record?.status, "failed")
    }
  }
})

test("direction refreshes only for a decisive deviation, including after a quiet turn", async () => {
  for (const director of [true, { playbook: "The harbor stays closed until dawn." }]) {
    const directInputs: string[] = []
    const probes: string[] = []
    const model = fake((o) => {
      const d = readStage(o)
      if (d.phase === "direct") {
        directInputs.push(o.prompt.map(fakeText).join("\n"))
        return {
          text: JSON.stringify({
            nextDirection: d.subject.includes("forest") ? "Use the forest path." : "Wait for the ferryman.",
          }),
        }
      }
      return defaultAnswer(d)
    })
    const S = makeSession({
      card: {
        ...chat,
        state: undefined,
        theaters: [],
        director,
      },
      rows: () => ({}),
      model: () => model,
      decision: () =>
        fakeDecision(({ state, questions }) => {
          assert.equal(typeof state, "string")
          const material = typeof state === "string" ? state : JSON.stringify(state)
          probes.push(material)
          assert.deepEqual(Object.keys(questions), ["deviation"])
          return { deviation: { type: "boolean", probability: material.includes("forest") ? 0.99 : 0.1 } }
        }),
    })
    const hasPlaybook = typeof director === "object"
    const root = await Effect.runPromise(outcome(S.act(null, { text: "arrive" })))
    assert.equal(root.direction, hasPlaybook ? "Wait for the ferryman." : undefined)
    if (hasPlaybook) assert.match(directInputs[0], /The harbor stays closed until dawn/)
    S.setNotebook(root.id, { nextDirection: "Listen to the tide.", beats: ["harbor"] })
    const calm = await Effect.runPromise(outcome(S.act(root.id, { text: "listen", note: "keep it short" })))
    assert.equal(calm.direction, "Listen to the tide.\nPlayer note: keep it short")
    const changed = await Effect.runPromise(outcome(S.act(calm.id, { text: "leave for the forest" })))
    assert.equal(changed.direction, "Use the forest path.")
    assert.equal(directInputs.length, hasPlaybook ? 2 : 1)
    assert.equal(probes.length, 2)
    assert.match(directInputs.at(-1)!, /"beats":\["harbor"\]/)
    assert.doesNotMatch(directInputs.at(-1)!, /Listen to the tide/)
    assert.match(probes[0], /Listen to the tide/)
    assert.doesNotMatch(probes[1], /Listen to the tide/)
    S.setNotebook(root.id, { nextDirection: "Call the boat back." })
    const reword = await Effect.runPromise(outcome(S.reword(calm.id)))
    assert.equal(reword.direction, calm.direction)
    const swipe = await Effect.runPromise(outcome(S.swipe(calm.id)))
    assert.equal(swipe.direction, "Call the boat back.\nPlayer note: keep it short")
  }
})

test("a guard with no director uses paragraph polish and preserves the narrator's single streamed draft", async () => {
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
  const node = await Effect.runPromise(outcome(S.act(null, { text: "open the door" })))
  assert.deepEqual(
    [S.log.nodes.size, node.rawProse, prose(node)],
    [1, raw, "The lantern flickered.\n\nThe room was still."],
  )
})

test("a quiet director leaves both the foreground direction and the settled notebook empty", async () => {
  const offstage: string[] = []
  const calls: Phase[] = []
  const model = fake((o) => {
    const d = readStage(o)
    calls.push(d.phase)
    if (d.phase === "direct") offstage.push(o.prompt.map(fakeText).join("\n"))
    return defaultAnswer(d)
  })
  const book = {
    ...chat,
    theaters: [],
    director: { playbook: "Leave quiet scenes open." },
    lore: [
      {
        id: "secret_identity_of_the_killer",
        layers: ["A concealed murderer."],
        unlock: { any: [] },
        offer: { any: [] },
      },
    ],
  }
  const S = makeSession({
    card: book,
    rows: () => ({}),
    model: () => model,
  })
  const other = await Effect.runPromise(outcome(S.act(null, { text: "the other branch" })))
  const node = await Effect.runPromise(outcome(S.act(null, { text: "watch the harbor" })))
  S.setField(node.id, [{ op: "replace", path: "/hp", value: 22 }])
  S.checkout(other.id)
  await Effect.runPromise(Stream.runDrain(S.prepareNotebook(node.id, () => true)!))
  assert.equal(node.direction, undefined)
  assert.equal(S.detail(node.id).notebook, undefined)
  const background = offstage.at(-1)!
  assert.match(background, /Leave quiet scenes open/)
  assert.match(background, /watch the harbor[\s\S]+hello world/)
  assert.match(background, /"hp":22/)
  const preview = view(book, {}, { stage: "direct" })
    .doc.map((m) => JSON.stringify(m.content))
    .join("\n")
  for (const request of [...offstage, preview]) {
    assert.doesNotMatch(request, /secret_identity_of_the_killer|A concealed murderer|"since"|"meta"/)
    assert.match(request, /<state>/)
  }
  assert.doesNotMatch(background, /the other branch/)
  calls.length = 0
  await Effect.runPromise(outcome(S.act(node.id, { text: "listen" })))
  assert.deepEqual(calls, ["narrate", "record"])
})

test("outline and offscreen memory cross quiet turns and transcript cuts only on their branch", async () => {
  const requests: string[] = []
  const S = makeSession({
    card: {
      ...chat,
      theaters: [],
      director: true,
      passages: [{ when: { path: "hp", is: 10 }, boundary: true, note: "Begin the new day." }],
    },
    rows: () => ({}),
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase === "direct") {
          requests.push(o.prompt.map(fakeText).join("\n"))
          return { text: "{}" }
        }
        return defaultAnswer(d)
      }),
  })
  const root = S.greet({ text: "Old scene only." }).node!
  S.setNotebook(root.id, {
    beats: ["Guard relieved"],
    offscreen: ["Courier at sea"],
    nextDirection: "Ask about the tide.",
  })
  const quiet = await Effect.runPromise(outcome(S.act(root.id, { text: "drink tea" })))
  assert.equal(quiet.direction, "Ask about the tide.")
  await Effect.runPromise(Stream.runDrain(S.prepareNotebook(quiet.id, () => true)!))
  assert.equal(S.log.nodes.get(quiet.id)!.notebook, undefined)
  assert.deepEqual(S.detail(quiet.id).notebook, { beats: ["Guard relieved"], offscreen: ["Courier at sea"] })
  assert.match(requests.at(-1)!, /Guard relieved.*Courier at sea/)
  const sibling = await Effect.runPromise(outcome(S.act(root.id, { text: "take another road" })))
  S.setNotebook(sibling.id, { offscreen: ["Sibling-only plan"] })
  S.setField(quiet.id, [{ op: "replace", path: "/hp", value: 10 }])
  const opening = await Effect.runPromise(outcome(S.runStage({ kind: "runStage", node: quiet.id, stage: "passage" })))
  assert.equal(opening.boundary, true)
  const assertMemory = (request: string) => {
    assert.match(request, /Guard relieved.*Courier at sea/)
    assert.doesNotMatch(request, /drink tea|Old scene only|Ask about the tide|Sibling-only plan/)
  }
  assertMemory(requests.at(-1)!)
  await Effect.runPromise(Stream.runDrain(S.prepareNotebook(opening.id, () => true)!))
  assertMemory(requests.at(-1)!)
  S.setNotebook(quiet.id, {})
  await Effect.runPromise(Stream.runDrain(S.prepareNotebook(opening.id, () => true)!))
  assert.doesNotMatch(requests.at(-1)!, /Guard relieved|Courier at sea|Sibling-only plan/)
})

test("director can clear resolved beats and offscreen threads with empty lists", async () => {
  const requests: string[] = []
  let reply = JSON.stringify({ offscreen: [] })
  const S = makeSession({
    card: { ...chat, theaters: [], director: true },
    rows: () => ({}),
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase === "direct") {
          requests.push(o.prompt.map(fakeText).join("\n"))
          return { text: reply }
        }
        return defaultAnswer(d)
      }),
  })
  const root = S.greet({ text: "Harbor dusk." }).node!
  S.setNotebook(root.id, { beats: ["Act 1"], offscreen: ["Courier at sea"] })
  const first = await Effect.runPromise(outcome(S.act(root.id, { text: "wait" })))
  await Effect.runPromise(Stream.runDrain(S.prepareNotebook(first.id, () => true)!))
  assert.deepEqual(S.log.nodes.get(first.id)!.notebook, { offscreen: [] })
  assert.deepEqual(S.detail(first.id).notebook, { beats: ["Act 1"] })
  reply = "{}"
  const second = await Effect.runPromise(outcome(S.act(first.id, { text: "continue" })))
  await Effect.runPromise(Stream.runDrain(S.prepareNotebook(second.id, () => true)!))
  assert.match(requests.at(-1)!, /"beats":\["Act 1"\]/)
  assert.doesNotMatch(requests.at(-1)!, /Courier at sea/)
  // Ancestor setField invalidates descendant machine preparation while preserving player edits.
  S.setField(root.id, [{ op: "replace", path: "/hp", value: 8 }])
  assert.equal(S.log.nodes.get(first.id)!.notebook, undefined)
  assert.deepEqual(S.log.nodes.get(root.id)!.notebook, { beats: ["Act 1"], offscreen: ["Courier at sea"] })
})

test("a successful rerecord invalidates machine preparation and preserves a player's replacement", async () => {
  let quiet = false
  let broken = false
  const S = makeSession({
    card: { ...chat, director: true },
    rows: () => recordingPlayer,
    model: () =>
      fake((o) => {
        const d = readStage(o)
        if (d.phase === "record" && broken) throw new Error("record unavailable")
        if (d.phase === "direct")
          return {
            text: quiet ? "{}" : JSON.stringify({ nextDirection: "Open the gate.", motifs: ["Repeated brass bells"] }),
          }
        return defaultAnswer(d, canned)
      }),
  })
  const root = S.greet({ text: "A guard." }).node!
  const first = await Effect.runPromise(outcome(S.act(root.id, { text: "approach" })))
  const node = await Effect.runPromise(outcome(S.act(first.id, { text: "ring the bell" })))
  const prepare = () => Effect.runPromise(Stream.runDrain(S.prepareNotebook(node.id, () => true)!))
  const rerecord = () =>
    Effect.runPromise(Stream.runDrain(S.runStage({ kind: "runStage", node: node.id, stage: "record" })))
  const snapshot = () => S.log.nodes.get(node.id)!
  await prepare()
  const generated = snapshot().notebook
  assert.equal(generated?.nextDirection, "Open the gate.")
  assert.deepEqual(snapshot().motifs, ["Repeated brass bells"])
  broken = true
  await assert.rejects(rerecord(), /record unavailable/)
  assert.deepEqual(snapshot().notebook, generated)
  assert.deepEqual(snapshot().motifs, ["Repeated brass bells"])
  broken = false
  quiet = true
  await rerecord()
  assert.equal(snapshot().notebook, undefined)
  assert.equal(snapshot().motifs, undefined)
  await prepare()
  assert.equal(snapshot().notebook, undefined)
  quiet = false
  for (const manual of [{ nextDirection: "Leave quietly." }, {}]) {
    S.setNotebook(node.id, manual)
    await rerecord()
    assert.equal(
      S.prepareNotebook(node.id, () => true),
      undefined,
    )
    assert.equal(snapshot().motifs, undefined)
    assert.deepEqual(snapshot().notebook, manual)
  }
})

test("sleep-time motifs belong to this prose window and only reach the next turn's polish", async () => {
  const motif = "Manuscript review: water compared with tarnished silver."
  const prompts: { phase: Phase; text: string; review: boolean }[] = []
  const model = fake((call) => {
    const d = readStage(call)
    const text = call.prompt.map(fakeText).join("\n")
    const review = Object.hasOwn(d.schemas ?? {}, "motifs")
    prompts.push({ phase: d.phase, text, review })
    if (d.phase === "direct" && review && text.includes("follow the river"))
      return { text: JSON.stringify({ motifs: [` ${motif} `, "", motif] }) }
    if (d.phase === "narrate") return { text: FIRST }
    return defaultAnswer(d)
  })
  const S = makeSession({
    card: {
      ...chat,
      director: true,
      lexicon: card.lexicon,
      theaters: [],
      passages: [{ when: { path: "hp", is: 10 }, boundary: true, note: "Start a new passage." }],
    },
    model: () => model,
    rows: () => ({}),
  })
  const act = (parent: Turn["id"], text: string) => Effect.runPromise(outcome(S.act(parent, { text })))
  const prepare = async (node: Turn) => {
    const start = prompts.length
    const events = await Effect.runPromise(Stream.runCollect(S.prepareNotebook(node.id, () => true)!))
    assert.deepEqual(
      prompts.slice(start).map((p) => p.phase),
      ["direct"],
    )
    return { request: prompts.at(-1)!, changed: events.some((e) => e.kind === "change") }
  }

  const blank = S.greet({ text: "" }).node!
  const first = await act(blank.id, "wake up")
  const second = await act(first.id, "walk outside")
  const early = await prepare(second)
  assert.equal(early.request.review, false)
  assert.equal(early.changed, false)

  const river = await act(second.id, "follow the river")
  const woods = await act(second.id, "walk into the woods")
  const offstage = await prepare(river)
  assert.equal(offstage.request.review, true)
  assert.doesNotMatch(offstage.request.text, /walk into the woods/)
  assert.equal(offstage.changed, true)
  assert.deepEqual(S.log.nodes.get(river.id)?.motifs, [motif])
  assert.equal(S.detail(river.id).notebook, undefined)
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
      S.setField(child.id, [{ op: "replace", path: "/hp", value: 10 }])
      prompts.length = 0
      const opening = await Effect.runPromise(
        outcome(S.runStage({ kind: "runStage", node: child.id, stage: "passage" })),
      )
      assert.equal(opening.boundary, true)
      assert.ok(prompts.some((p) => p.phase === "polish"))
      assert.ok(prompts.every((p) => !p.text.includes(motif)))
      const nextEpoch = await prepare(opening)
      assert.equal(nextEpoch.request.review, false)
      assert.doesNotMatch(nextEpoch.request.text, /follow the river/)
    }
  }
})
