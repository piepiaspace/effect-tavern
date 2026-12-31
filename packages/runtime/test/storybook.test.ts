// StorybookSpec schema, static graph validator, `validateCard` integration, and runtime projection/diverts (#343).
import { laid } from "../support/perform.ts"
import assert from "node:assert/strict"
import { fake, fakeText, ModelError, type FakeCall } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { validateCard } from "../src/author.ts"
import { resolve } from "../src/layer.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { makeSession, outcome } from "../src/session.ts"
import { checkStorybook, decodeStorybook, startKnots, storybookSummary, type StorybookSpec } from "../src/storybook.ts"
import { view } from "../src/view.ts"
import { defaultAnswer, readStage, submit } from "../support/script.ts"
import { chat } from "./cards/index.ts"

const said = (call: FakeCall) => call.prompt.map((m) => ({ role: m.role, text: fakeText(m) }))

const validBook: StorybookSpec = decodeStorybook({
  knots: [
    {
      id: "opening",
      kind: "start",
      title: "涵玉殿辞行",
      brief: "师门议事将散，师兄暗中递来一封密信。",
      diverts: [
        { to: "road", cue: "主角收下密信并离开山门" },
        { to: "stay", when: { path: "/bond", op: "gte", value: 3 } },
      ],
    },
    {
      id: "road",
      kind: "beat",
      title: "官道夜雨",
      brief: "驿道雨急，茶棚里有人打听江南旧案。",
      diverts: [{ to: "finale", cue: "抵达越州苦竹岭" }],
    },
    {
      id: "stay",
      kind: "beat",
      title: "留山密谈",
      brief: "夜深人静，师兄在偏殿吐露旧案端倪。",
      diverts: [{ to: "finale", cue: "决定动身下山" }],
    },
    {
      id: "finale",
      kind: "end",
      title: "苦竹岭重逢",
      brief: "竹林深处，故人旧约终于揭晓。",
    },
  ],
})

test("valid branching/converging storybook passes checkStorybook and validateCard", () => {
  assert.deepEqual(checkStorybook(validBook), [])
  assert.deepEqual(startKnots(validBook), ["opening"])
  assert.deepEqual(storybookSummary(validBook), {
    total: 4,
    starts: ["涵玉殿辞行"],
    ends: 1,
  })
  const checked = validateCard({ ...chat, storybook: validBook })
  const errors = checked.diagnostics.filter((d) => d.level === "error")
  assert.deepEqual(errors, [])
})

test("checkStorybook catches missing start/end, duplicate ids, missing targets, unreachable islands, and dead ends", () => {
  const noEnd = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "a", kind: "start", title: "A", brief: "start", diverts: [{ to: "b" }] },
        { id: "b", kind: "beat", title: "B", brief: "loop", diverts: [{ to: "a" }] },
      ],
    }),
  )
  assert.ok(noEnd.some((d) => d.message.includes('kind "end"')))

  const islandAndDeadEnd = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "s", kind: "start", title: "Start", brief: "s", diverts: [{ to: "e" }, { to: "trap" }] },
        { id: "trap", kind: "beat", title: "Trap", brief: "dead end" },
        { id: "island", kind: "beat", title: "Island", brief: "unreachable", diverts: [{ to: "e" }] },
        { id: "e", kind: "end", title: "End", brief: "done" },
      ],
    }),
  )
  assert.ok(islandAndDeadEnd.some((d) => d.path === "storybook.knots.island" && d.message.includes("not reachable")))
  assert.ok(islandAndDeadEnd.some((d) => d.path === "storybook.knots.trap" && d.message.includes("no path to any end")))

  const badTarget = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "s", kind: "start", title: "Start", brief: "s", diverts: [{ to: "ghost" }] },
        { id: "e", kind: "end", title: "End", brief: "done" },
      ],
    }),
  )
  assert.ok(badTarget.some((d) => d.path === "storybook.knots.s.diverts[0].to" && d.message.includes("does not exist")))

  const dupId = checkStorybook(
    decodeStorybook({
      knots: [
        { id: "s", kind: "start", title: "Start", brief: "s", diverts: [{ to: "e" }] },
        { id: "s", kind: "end", title: "Dup", brief: "dup" },
        { id: "e", kind: "end", title: "End", brief: "done" },
      ],
    }),
  )
  assert.ok(dupId.some((d) => d.message.includes('duplicate knot id "s"')))
})

test("validateCard checks storybook when conditions against card.state", () => {
  const withBadCond = decodeStorybook({
    knots: [
      {
        id: "s",
        kind: "start",
        title: "Start",
        brief: "start",
        diverts: [{ to: "e", when: { path: "/nonexistent_field", op: "gte", value: 1 } }],
      },
      { id: "e", kind: "end", title: "End", brief: "done" },
    ],
  })
  const checked = validateCard({ ...chat, storybook: withBadCond })
  assert.ok(
    checked.diagnostics.some(
      (d) => d.rule === "state-path" && d.path === "storybook.knots.s.diverts[0].when" && d.level === "error",
    ),
  )
})

test("runtime: projects only active knot into Zone 4 (zero spoilers), advances on pure when divert, and rolls back on branch", async () => {
  const narrates: string[] = []
  let recordTurn = 0
  const s = makeSession({
    card: { ...chat, lore: [], storybook: validBook },
    rows: () => ({}),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") {
          narrates.push(
            said(call)
              .map((m) => m.text)
              .join("\n"),
          )
          return { text: "你听完师兄低声叮嘱，心里有了计较。" }
        }
        if (doc.phase === "record") {
          recordTurn++
          // First turn raises /bond to 3 -> triggers pure `when: { path: "/bond", op: "gte", value: 3 }` divert to `stay`
          return submit(doc, recordTurn === 1 ? { state: { bond: 3 }, events: [] } : { state: {}, events: [] })
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "涵玉殿晨钟未歇。" }).node!.id
  assert.deepEqual(
    s.detail(root).activeKnots?.map((k) => k.id),
    ["opening"],
  )

  // Turn 1: only `opening` brief is projected; `road`, `stay`, `finale` are 0 bytes (zero spoilers)
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "与师兄深谈。" } })))
  const t1 = s.log.head!
  assert.match(narrates[0], /<storybook>[\s\S]*师门议事将散，师兄暗中递来一封密信。[\s\S]*<\/storybook>/)
  assert.doesNotMatch(narrates[0], /驿道雨急|夜深人静|竹林深处/)
  assert.match(narrates[0], /the player's line above and any Player note decide what happens next/)

  // After turn 1 settles with bond=3, pure `when` divert folds to `stay` in 0ms without persisting Turn.activeKnots
  assert.equal(s.log.nodes.get(t1)!.activeKnots, undefined)
  assert.deepEqual(
    s.detail(t1).activeKnots?.map((k) => k.id),
    ["stay"],
  )

  // Turn 2: projects ONLY `stay` brief (opening & finale absent)
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: t1, input: { text: "追问旧案。" } })))
  assert.match(narrates[1], /<storybook>[\s\S]*夜深人静，师兄在偏殿吐露旧案端倪。[\s\S]*<\/storybook>/)
  assert.doesNotMatch(narrates[1], /师门议事将散|竹林深处/)

  // Branch from `root` (rollback): active knot atomically resets to `opening`
  await Effect.runPromise(
    outcome(s.perform({ kind: "advance", parent: root, input: { text: "转身离开，不听废话。" } })),
  )
  const branch = s.log.head!
  assert.match(narrates[2], /<storybook>[\s\S]*师门议事将散，师兄暗中递来一封密信。[\s\S]*<\/storybook>/)
  assert.doesNotMatch(narrates[2], /夜深人静/)
  // No Decision model bound -> cue divert to `road` does NOT fire, stays on `opening`
  assert.equal(s.log.nodes.get(branch)!.activeKnots, undefined)
  assert.deepEqual(
    s.detail(branch).activeKnots?.map((k) => k.id),
    ["opening"],
  )
})

test("runtime: cue divert advances on clear Decision hit and stays put when Decision is blocked or uncertain", async () => {
  let mode: "hit" | "blocked" | "low" = "blocked"
  const s = makeSession({
    card: { ...chat, lore: [], storybook: validBook },
    rows: () => ({}),
    decision: () => ({
      modelId: "test-decision",
      decide: (_state, questions) => {
        if (mode === "blocked") {
          return Effect.fail(
            new ModelError({
              message: "blocked by safety",
              cause: new Error("blocked"),
              fault: { code: "upstream", status: 400, message: "blocked" },
            }),
          )
        }
        const p = mode === "hit" ? 0.95 : 0.4
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { probability: p }]))
        return Effect.succeed({
          answers: answers as never,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
        })
      },
    }),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "你收起密信，推开山门步入夜色。" }
        if (doc.phase === "record") return submit(doc, { state: {}, events: [] })
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id

  // 1. Blocked Decision probe -> stays on `opening`
  mode = "blocked"
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "独自出发。" } })))
  const tBlocked = s.log.head!
  assert.deepEqual(
    s.detail(tBlocked).activeKnots?.map((k) => k.id),
    ["opening"],
  )

  // 2. Uncertain (p <= HI) Decision probe -> stays on `opening`
  mode = "low"
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "犹豫不决。" } })))
  const tLow = s.log.head!
  assert.deepEqual(
    s.detail(tLow).activeKnots?.map((k) => k.id),
    ["opening"],
  )

  // 3. Clear hit (p > HI) Decision probe -> advances to `road`
  mode = "hit"
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "收下密信离开山门。" } })))
  const tHit = s.log.head!
  assert.deepEqual(s.log.nodes.get(tHit)!.activeKnots, ["road"])
  assert.deepEqual(
    s.detail(tHit).activeKnots?.map((k) => k.id),
    ["road"],
  )
})

test("runtime: cue expands {{user}} placeholder, layer.holes finds storybook holes, skipStage(record) keeps the scene's cue, preview/view project <storybook>", async () => {
  const namedBook = decodeStorybook({
    knots: [
      {
        id: "s",
        kind: "start",
        title: "初见{{companion}}",
        brief: "{{user}}与{{companion}}在渡口相遇。",
        diverts: [
          { to: "e", cue: "{{user}}答应与{{companion}}同行" },
          { to: "e", when: { path: "/bond", op: "gte", value: 5 } },
        ],
      },
      { id: "e", kind: "end", title: "终局", brief: "旅程结束。" },
    ],
  })
  const card = { ...chat, lore: [], names: { companion: "阿青" }, persona: { name: "沈照" }, storybook: namedBook }

  // 1. layer.resolve().holes finds unfilled storybook holes (title, brief, cue)
  const resolved = resolve({ ...card, names: {} }, {})
  assert.ok(resolved.holes.includes("companion"))

  // 2. previewNarrate and view() both project <storybook> with expanded names
  const preview = previewNarrate({
    facet: "card",
    card,
    rows: {},
    connection: { prefill: false, reasoningBack: false },
    input: { text: "你好" },
  })
  const previewText = preview.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
  assert.match(previewText, /<storybook>[\s\S]*沈照与阿青在渡口相遇。[\s\S]*<\/storybook>/)

  const viewed = view(card, {}, { stage: "narrate", input: "你好" })
  assert.match(viewed.text, /<storybook>[\s\S]*沈照与阿青在渡口相遇。[\s\S]*<\/storybook>/)

  // 3. cue sent to Decision has {{user}} and {{companion}} expanded
  const seenQuestions: string[] = []
  const s = makeSession({
    card,
    rows: () => ({}),
    decision: () => ({
      modelId: "test-decision",
      decide: (_state, questions) => {
        for (const q of Object.values(questions)) seenQuestions.push(q.instructions)
        const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { probability: 0.95 }]))
        return Effect.succeed({
          answers: answers as never,
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
        })
      },
    }),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "沈照点头答应与阿青同行。" }
        if (doc.phase === "record") return submit(doc, { state: { bond: 3 }, events: [] })
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "一起走吧。" } })))
  const t1 = s.log.head!
  assert.ok(seenQuestions.some((q) => q.includes("沈照答应与阿青同行") && !q.includes("{{user}}")))
  assert.deepEqual(s.log.nodes.get(t1)!.activeKnots, ["e"])

  // 4. skipStage(record) drops what record wrote, and the scene's cue, judged again, still lands on `e`
  await Effect.runPromise(Stream.runDrain(s.perform({ kind: "skipStage", node: t1, stage: "record" })))
  assert.equal(s.log.nodes.get(t1)!.record, undefined)
  assert.deepEqual(s.log.nodes.get(t1)!.activeKnots, ["e"])

  // 5. static greet with opening patches folds pure when diverts immediately in derived.activeKnots
  const jumped = laid(s, { text: "直接满好感开局。", patches: [{ op: "replace", path: "/bond", value: 5 }] }).node!.id
  assert.equal(s.log.nodes.get(jumped)!.activeKnots, undefined)
  assert.deepEqual(
    s.detail(jumped).activeKnots?.map((k) => k.id),
    ["e"],
  )
})

const cueDecision = (asked: string[][], probability: () => number) => () =>
  ({
    modelId: "test-decision",
    decide: (_state: unknown, questions: Record<string, { instructions: string }>) => {
      asked.push(Object.values(questions).map((q) => q.instructions))
      const answers = Object.fromEntries(Object.keys(questions).map((k) => [k, { probability: probability() }]))
      return Effect.succeed({ answers: answers as never, usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 } })
    },
  }) as const

test("runtime: a failed record still moves the storybook on the committed scene, and a rerun evaluates afresh from the parent's knots (#346)", async () => {
  let recording: "fail" | "bond" = "fail"
  let probability = 0.95
  const asked: string[][] = []
  const s = makeSession({
    card: { ...chat, lore: [], storybook: validBook },
    rows: () => ({}),
    decision: cueDecision(asked, () => probability),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "你收起密信，推开山门步入夜色。" }
        if (doc.phase === "record" && !doc.asked.length) {
          if (recording === "fail") throw new Error("upstream refused")
          return submit(doc, { state: { bond: 3 }, events: [] })
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "收下密信离开山门。" } })))
  const t1 = s.log.head!
  const failed = s.log.nodes.get(t1)!
  // record stays failed and wrote nothing; the cue judged on the committed scene moved opening → road
  assert.equal(failed.stages?.record?.status, "failed")
  assert.equal(failed.record, undefined)
  assert.deepEqual(failed.activeKnots, ["road"])
  assert.deepEqual(
    s.detail(t1).activeKnots?.map((k) => k.id),
    ["road"],
  )
  assert.ok(asked.at(-1)!.some((q) => q.includes("主角收下密信并离开山门")))

  // the rerun records bond 3 and the cue is now unsure: evaluated from the parent's `opening`, not on top of `road`,
  // so the pure bond divert lands on `stay` and nothing of the first result is kept
  recording = "bond"
  probability = 0.4
  await Effect.runPromise(outcome(s.perform({ kind: "runStage", node: t1, stage: "record" })))
  const rerun = s.log.nodes.get(t1)!
  assert.equal(rerun.stages?.record?.status, "committed")
  assert.equal(rerun.activeKnots, undefined)
  assert.deepEqual(
    s.detail(t1).activeKnots?.map((k) => k.id),
    ["stay"],
  )
  assert.ok(asked.at(-1)!.some((q) => q.includes("主角收下密信并离开山门")))
  assert.ok(!asked.flat().some((q) => q.includes("抵达越州苦竹岭")))
})

test("runtime: a Stop during record moves no knot and asks no cue (#346)", async () => {
  const halt = makeSignal()
  const asked: string[][] = []
  const s = makeSession({
    card: { ...chat, lore: [], storybook: validBook },
    rows: () => ({}),
    decision: cueDecision(asked, () => 0.95),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "你收起密信，推开山门步入夜色。" }
        if (doc.phase === "record" && !doc.asked.length) {
          halt.send({ kind: "stop" })
          throw new Error("upstream refused")
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id
  await Effect.runPromise(
    Stream.runDrain(s.perform({ kind: "advance", parent: root, input: { text: "收下密信离开山门。" } }, halt.signal)),
  )
  const t1 = s.log.nodes.get(s.log.head!)!
  assert.equal(t1.parent, root)
  assert.equal(t1.stages?.record, undefined)
  assert.equal(t1.activeKnots, undefined)
  assert.ok(!asked.flat().some((q) => q.includes("主角收下密信并离开山门")))
  assert.deepEqual(
    s.detail(t1.id).activeKnots?.map((k) => k.id),
    ["opening"],
  )
})

test("runtime: declining record, settled or in flight, moves the storybook on the scene as record leaves it (#346)", async () => {
  let probability = 0.4
  const asked: string[][] = []
  const halt = makeSignal()
  let skipInFlight = false
  const s = makeSession({
    card: { ...chat, lore: [], storybook: validBook },
    rows: () => ({}),
    decision: cueDecision(asked, () => probability),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "你收起密信，推开山门步入夜色。" }
        if (doc.phase === "record" && !doc.asked.length) {
          if (skipInFlight) {
            halt.send({ kind: "skip", node: s.log.head!, stage: "record" })
            return { ...submit(doc, { state: { bond: 3 }, events: [] }), delay: 1000 }
          }
          return submit(doc, { state: { bond: 3 }, events: [] })
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id

  // a committed record with bond 3 and an unsure cue: the pure divert lands on `stay`
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "收下密信离开山门。" } })))
  const t1 = s.log.head!
  assert.deepEqual(
    s.detail(t1).activeKnots?.map((k) => k.id),
    ["stay"],
  )
  // declined later: bond is back where the parent left it, and the cue, now clear, still moves opening → road
  probability = 0.95
  await Effect.runPromise(Stream.runDrain(s.perform({ kind: "skipStage", node: t1, stage: "record" })))
  const skipped = s.log.nodes.get(t1)!
  assert.deepEqual([skipped.stages?.record?.status, skipped.record], ["skipped", undefined])
  assert.deepEqual(skipped.activeKnots, ["road"])
  assert.deepEqual(
    s.detail(t1).activeKnots?.map((k) => k.id),
    ["road"],
  )

  // declined while record runs: the same
  skipInFlight = true
  await Effect.runPromise(
    Stream.runDrain(s.perform({ kind: "advance", parent: root, input: { text: "收下密信离开山门。" } }, halt.signal)),
  )
  const t2 = s.log.nodes.get(s.log.head!)!
  assert.notEqual(t2.id, t1)
  assert.deepEqual([t2.stages?.record?.status, t2.record, t2.activeKnots], ["skipped", undefined, ["road"]])
})

test("runtime: Card.pipeline.offstage: false stops background motifs/dream without blocking in-turn storybook cue diverts (P1-4)", async () => {
  const asked: string[][] = []
  let dreamCalls = 0
  let motifsCalls = 0
  const s = makeSession({
    card: { ...chat, lore: [], storybook: validBook, pipeline: { offstage: false } },
    rows: () => ({}),
    decision: cueDecision(asked, () => 0.95),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "narrate") return { text: "你收起密信，推开山门步入夜色。" }
        if (doc.phase === "record") return submit(doc, { state: {}, events: [] })
        if (doc.phase === "direct") {
          dreamCalls++
          motifsCalls++
        }
        return defaultAnswer(doc, { options: [] })
      }),
  })
  const root = laid(s, { text: "开局。" }).node!.id
  await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: root, input: { text: "收下密信离开山门。" } })))
  const t1 = s.log.head!
  // In-turn storybook cue still evaluated and advanced opening → road even with offstage: false
  assert.deepEqual(s.log.nodes.get(t1)?.activeKnots, ["road"])
  assert.ok(asked.at(-1)!.some((q) => q.includes("主角收下密信并离开山门")))
  // Background offstage jobs (motifs & dream) remain blocked by offstage: false
  assert.equal(
    s.prepareMotifs(t1, () => false),
    undefined,
  )
  assert.equal(s.prepareDream(t1), undefined)
  assert.equal(motifsCalls, 0)
  assert.equal(dreamCalls, 0)
})
