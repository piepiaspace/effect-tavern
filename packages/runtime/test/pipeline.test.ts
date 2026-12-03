import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { test } from "vite-plus/test"
import { Arbitrary, Cause, Effect, Exit, Schema, Stream } from "effect"
import { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { makeSession, outcome, type Event, type Phase, type Turn } from "../src/session.ts"
import { prose } from "../src/journal.ts"
import * as Log from "../src/log.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { full, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
// The staged pipeline (docs/turn-pipeline-sdd-brief.md §2.3, §五 1): once decide has answered and the narrator has
// written, every later stage's failure is an outcome on the node and never costs the prose; nothing a run writes says
// "pending"; a failed decide writes nothing. Then the boundaries of the pipeline's one rewrite and of an edit.

// The self-check card with every stage on: lore for lookup, a director, a guard for check to find broken, a lexicon
// hit for polish in every draft, the recording rows (notes settled by record, options an automatic theater), and a
// passage that opens after every turn and digests the notes.
const card = {
  ...full,
  director: true,
  lore: full.lore.map((e) => (e.id === "li" ? { ...e, offer: { all: [] } } : e)),
  lexicon: [{ id: "phrase", pattern: "不是*而是", hint: "八股" }],
  passages: [{ when: { all: [] }, text: "次日。", digest: ["notes"] }],
}
const FIRST = "第一稿：不是这样而是那样。".repeat(24)
const SECOND = "第二稿：不是此处而是彼处。".repeat(24)
const canned = { notes: "N", options: ["A", "B", "C", "D"], people: [], scene: { place: "P", present: [] } }

/** The stages a fault can be put in, and the three faults a model can give: a failed call, no model, a broken
 *  connection. decide and the first draft always answer. */
const STAGES = ["lookup", "direct", "check", "rewrite", "polish", "record", "theater", "passage"] as const
type Faulted = (typeof STAGES)[number]
const Fault = Schema.Literals(["none", "call", "no-model", "connection"])
type Fault = typeof Fault.Type

const digesting = (o: FakeCall) => readStage(o).subject.includes("preceding story transcript")
/** Which of the faulted stages a record-phase call is: the settlement, a theater, or a passage's digest. */
const recordKind = (o: FakeCall): Faulted => {
  const d = readStage(o)
  return digesting(o) ? "passage" : d.tools.includes("finish_record") ? "record" : "theater"
}

const scripted = (faults: Partial<Record<Faulted, Fault>>) => {
  let narrations = 0
  let checks = 0
  const replyOf = (o: FakeCall): FakeReply => {
    const d = readStage(o)
    if (d.phase === "narrate") return { text: narrations === 1 ? FIRST : SECOND }
    if (d.phase === "check")
      return { text: JSON.stringify({ fired: [], violated: ++checks === 1 ? [card.guard[0]] : [] }) }
    return defaultAnswer(d, canned)
  }
  const failsHere = (o: FakeCall) => {
    const d = readStage(o)
    const stage: Faulted | undefined =
      d.phase === "narrate"
        ? narrations > 1
          ? "rewrite"
          : undefined
        : d.phase === "record"
          ? recordKind(o)
          : (STAGES as readonly string[]).includes(d.phase)
            ? (d.phase as Faulted)
            : undefined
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
    if (phase === "narrate") narrations++
    const stage: Faulted | undefined =
      phase === "narrate"
        ? narrations > 1
          ? "rewrite"
          : undefined
        : phase === "record"
          ? undefined
          : (phase as Faulted)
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

/** The turn's own nodes under `root`: the first draft, and the rewrite when there is one. */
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
      const [first, rewrite] = versions(S, root.id)
      // the first draft stands whatever came after it; the rewrite is a second version beside it, never over it
      assert.equal(first.rawProse ?? prose(first), FIRST)
      const rewrote = !on("check") && !on("rewrite")
      assert.equal(rewrite !== undefined, rewrote)
      const turn = rewrite ?? first
      if (rewrite) {
        assert.equal(rewrite.sibling, "rewrite")
        assert.equal(rewrite.rawProse ?? prose(rewrite), SECOND)
      }
      if (on("lookup")) assert.equal(first.stages?.lookup?.status, "failed")
      assert.ok(first.opportunities.length)
      assert.equal(first.stages?.direct?.status, on("direct") ? "failed" : undefined)
      if (on("check")) assert.equal(first.stages?.check?.status, "failed")
      else assert.equal(first.stages?.check?.status, "committed")
      for (const stage of ["lookup", "direct", "check", "polish"] as const) {
        const failed = (stage === "polish" ? turn : first).stages?.[stage]
        if (faults[stage] === "no-model") assert.equal(failed?.code, "no-model")
        if (faults[stage] === "connection") assert.equal(failed?.code, "provider-no-key")
      }
      if (on("polish")) assert.equal(turn.stages?.polish?.status, "failed")
      else assert.notEqual(turn.stages?.polish?.status, "failed")
      assert.equal(turn.stages?.record?.status, on("record") ? "failed" : "committed")
      if (on("theater")) assert.deepEqual(turn.stages?.theater?.failedProducts, ["options"])
      else assert.deepEqual(turn.products.options, canned.options)
      // a passage opens only on a committed record; a failed one is the passage's outcome on the turn's node
      const child = [...S.log.nodes.values()].find((t) => t.parent === turn.id)
      if (on("record")) assert.deepEqual([turn.stages?.passage, child], [undefined, undefined])
      else if (on("passage")) assert.deepEqual([turn.stages?.passage?.status, child], ["failed", undefined])
      else assert.deepEqual([turn.stages?.passage?.status, child?.passage], ["committed", true])
      // the version that did not go on is a version, never settled
      if (rewrite) assert.equal(first.stages?.record, undefined)
    }),
  { arbitrary: { runs: 60 } },
)

test("a decide that fails writes nothing: the stream fails, no node, the player's input untouched", async () => {
  for (const fault of ["call", "no-model"] as const) {
    let decided = false
    const model = fake((o) => {
      const d = readStage(o)
      if (d.phase === "decide" && fault === "call") throw new Error("decide refused")
      return defaultAnswer(d, canned)
    })
    const writes: unknown[] = []
    const S = makeSession({
      card,
      rows: () => recordingPlayer,
      model: (phase) => {
        if (phase === "decide" && fault === "no-model") {
          decided = true
          throw new NoModel()
        }
        return model
      },
      store: { read: () => undefined, write: (c) => void writes.push(c) },
    })
    const root = S.greet(card.greetings[0]).node!
    writes.length = 0
    const exit = await Effect.runPromiseExit(Stream.runDrain(S.act(root.id, { text: "出剑" })))
    assert.ok(Exit.isFailure(exit))
    assert.deepEqual([S.log.nodes.size, S.log.head, writes.length], [1, root.id, 0])
    if (fault === "no-model") assert.ok(decided)
  }
})

test("a rewrite that fails before its first word leaves the first draft to go on through polish and record", async () => {
  const { S, root, exit, events } = await run({ rewrite: "call" })
  assert.ok(Exit.isSuccess(exit))
  const [only, ...more] = versions(S, root.id)
  assert.deepEqual(more, [])
  assert.equal(only.rawProse ?? prose(only), FIRST)
  assert.deepEqual(only.violated, [card.guard[0]]) // check's verdict on the draft that stands
  assert.notEqual(only.stages?.polish?.status, "failed")
  assert.equal(only.stages?.record?.status, "committed")
  // the failed rewrite's call is the first draft's, filed under it
  const failed = events.filter((e) => e.kind === "call" && e.phase === "narrate" && e.fault)
  assert.equal(failed.length, 1)
  assert.ok(S.log.nodes.get(only.id))
})

test("a Stop before the rewrite's first word ends the run on the first draft", async () => {
  const stop = makeSignal()
  let narrations = 0
  const model = fake((o) => {
    const d = readStage(o)
    if (d.phase === "narrate") {
      if (++narrations === 2) stop.send({ kind: "stop" })
      return { text: narrations === 1 ? FIRST : SECOND, delay: 1 }
    }
    if (d.phase === "check") return { text: JSON.stringify({ fired: [], violated: [card.guard[0]] }) }
    return defaultAnswer(d, canned)
  })
  const S = makeSession({ card, rows: () => recordingPlayer, model: () => model })
  const root = S.greet(card.greetings[0]).node!
  const phases: string[] = []
  const exit = await Effect.runPromiseExit(
    Stream.runForEach(S.act(root.id, { text: "我拔剑。" }, stop.signal), (e) =>
      Effect.sync(() => void (e.kind === "call" && phases.push(e.phase))),
    ),
  )
  assert.ok(Exit.isSuccess(exit))
  const [only, ...more] = versions(S, root.id)
  assert.deepEqual(more, [])
  assert.deepEqual([prose(only), only.end, only.stages?.record], [FIRST, "end", undefined])
  // nothing after the stop asks a model: no polish, no record, no theater
  assert.ok(!phases.includes("polish") && !phases.includes("record"), phases.join())
})

test("an edit lands the player's prose first, whatever the models do after, with no stages or polish of the old", async () => {
  const S0 = makeSession({ card, rows: () => recordingPlayer, model: scripted({}) })
  const opening = S0.greet(card.greetings[0]).node!
  await Effect.runPromise(outcome(S0.act(opening.id, { text: "我拔剑。" })))
  const t = versions(S0, opening.id).at(-1)!
  assert.ok(t.stages !== undefined)
  // every model gone: the edit's check and record fail, the player's words stand on a fresh sibling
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
    // there is this edit's own (its check, record and theaters, failed with no model)
    for (const kept of ["lookup", "direct", "narrate", "polish", "passage"] as const)
      assert.equal(edited.stages?.[kept], undefined, kept)
    if (target === t.id) {
      assert.equal(edited.stages?.check?.status, "failed")
      assert.equal(edited.stages?.record?.status, "failed")
    }
  }
})
