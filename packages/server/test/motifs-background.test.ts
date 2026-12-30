import { committed } from "@effect-tavern/runtime/support/perform.ts"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import type { Turn } from "@effect-tavern/runtime/src/session.ts"
import { test, vi } from "vite-plus/test"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { collect } from "./helpers.ts"

// Sleep-time motifs (runtime pipeline/stages/motifs.ts) run in the background after a turn settles, once three recent
// scenes stand. Polish rewrites a cliché in every scene so each turn keeps a second take to compare against, the
// condition under which motifs are gathered without a decision model.
const MOTIF = "Gates compared with closed eyes."
const card = { ...chat, lexicon: [{ id: "phrase", pattern: "不是.{0,18}?而是", tag: "cliche" as const }] }
const isMotifs = (call: FakeCall) => {
  const doc = readStage(call)
  return doc.phase === "direct" && Object.hasOwn(doc.schemas ?? {}, "motifs")
}
const answer = (call: FakeCall): FakeReply => {
  const doc = readStage(call)
  if (isMotifs(call)) return { text: JSON.stringify({ motifs: [MOTIF] }) }
  if (doc.phase === "narrate") return { text: "城门不是开着而是关着。".repeat(30) }
  if (doc.phase === "polish")
    return { text: JSON.stringify(Object.fromEntries(doc.targets.map(([id]) => [id, "城门紧闭。"]))) }
  return defaultAnswer(doc, { options: [] })
}

/** Plays the opening and two turns, the third scene starting motifs in the background. */
const play = async (lib: ReturnType<typeof library>) => {
  lib.cards.install(card, { via: "file" })
  const story = lib.stories.create(card.id)
  await collect(lib.submit(story, { kind: "greet" }))
  const s = lib.session(story)
  const root = s.log.head!
  await collect(lib.submit(story, { kind: "advance", input: { text: "Wait by the gate." } }))
  const last = await collect(lib.submit(story, { kind: "advance", input: { text: "Knock on the gate." } }))
  const ended = last.flatMap((e) => (e.kind === "run" ? [e.runId] : []))[0]
  return { story, s, root, ended }
}

/** Hold the first motifs call even after abort, so a late provider response really arrives. */
const holdingMotifs = async () => {
  const entered = Promise.withResolvers<FakeCall>()
  const release = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const model = fake(answer)
  const sdk = model.model
  assert.ok(typeof sdk === "object" && sdk.specificationVersion === "v4")
  const generate = sdk.doGenerate.bind(sdk)
  let first = true
  sdk.doGenerate = async (call) => {
    if (!first || !isMotifs(call)) return generate(call)
    first = false
    entered.resolve(call)
    await release.promise
    const result = await generate(call)
    answered.resolve()
    return result
  }
  const data = open(":memory:")
  const lib = library({ data, model: () => model })
  const { story, s, root, ended } = await play(lib)
  const call = await entered.promise
  const anchor = s.log.head!
  assert.equal(lib.turn(story).busy, null)
  assert.equal(lib.stories.list()[0].preparing, anchor)
  return { lib, story, s, root, anchor, data, call, release, answered, ended }
}

const stored = (
  data: ReturnType<typeof open>,
  story: Parameters<ReturnType<typeof open>["store"]>[0],
  id: Turn["id"],
) =>
  data
    .store<Turn>(story)
    .read()!
    .nodes.find((t) => t.id === id)!

test("a rapid next turn and Stop preempt sleep-time motifs while the composer is free", async () => {
  for (const interrupt of ["input", "stop"] as const) {
    const { lib, story, s, anchor, data, call, release, answered } = await holdingMotifs()
    try {
      if (interrupt === "stop") assert.equal(lib.stop(story), "halted")
      else {
        const events = await collect(lib.submit(story, { kind: "advance", input: { text: "Leave at once." } }))
        assert.ok(events.every((e) => e.kind !== "error"))
        const child = s.log.nodes.get(s.log.head!)!
        assert.equal(child.parent, anchor)
      }
      assert.equal(call.abortSignal?.aborted, true)
      release.resolve()
      await answered.promise
      await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
      assert.equal(s.log.nodes.get(anchor)!.motifs, undefined)
      assert.equal(stored(data, story, anchor).motifs, undefined)
    } finally {
      release.resolve()
      lib.abort()
      data.close()
    }
  }
})

test("a late stop naming the run that ended leaves the background preparation running", async () => {
  const { lib, story, anchor, data, call, release, ended } = await holdingMotifs()
  try {
    assert.equal(lib.stop(story, ended), null)
    assert.equal(call.abortSignal?.aborted, false)
    assert.equal(lib.turn(story).preparing, anchor)
    release.resolve()
    await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
    assert.deepEqual(lib.session(story).log.nodes.get(anchor)!.motifs, [MOTIF])
  } finally {
    release.resolve()
    lib.abort()
    data.close()
  }
})

test("late motifs compare the captured branch before writing", async () => {
  for (const change of ["none", "ancestor"] as const) {
    const { lib, story, s, root, anchor, data, release } = await holdingMotifs()
    try {
      // Mutate directly so these cases exercise the commit guard independently of host preemption.
      if (change === "ancestor")
        committed(s.perform({ kind: "setField", node: root, patches: [{ op: "replace", path: "/bond", value: 4 }] }))
      release.resolve()
      await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
      const expected = change === "none" ? [MOTIF] : undefined
      assert.deepEqual(s.log.nodes.get(anchor)!.motifs, expected)
      assert.deepEqual(stored(data, story, anchor).motifs, expected)
    } finally {
      lib.abort()
      release.resolve()
      data.close()
    }
  }
})

test("a failing background preparation clears preparing cleanly without breaking the story", async () => {
  const data = open(":memory:")
  let failed = 0
  const lib = library({
    data,
    model: () =>
      fake((call) => {
        if (isMotifs(call)) {
          failed++
          throw new Error("upstream 503")
        }
        return answer(call)
      }),
  })
  try {
    const { story } = await play(lib)
    await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
    assert.equal(failed, 1)
    assert.equal(lib.turn(story).busy, null)
    const next = await collect(lib.submit(story, { kind: "advance", input: { text: "Try again." } }))
    assert.ok(next.every((e) => e.kind !== "error"))
  } finally {
    lib.abort()
    data.close()
  }
})

test("closing offstage on the card's pipeline ends motifs in flight, unwritten; closing dream alone leaves them", async () => {
  for (const pipeline of [{ offstage: false }, { dream: false }] as const) {
    const { lib, story, anchor, data, call, release } = await holdingMotifs()
    try {
      const cardId = lib.stories.list().find((s) => s.id === story)!.card
      const { card } = lib.cards.whole(cardId)
      lib.cards.save(cardId, { ...card, pipeline })
      const closed = pipeline.offstage === false
      assert.equal(call.abortSignal?.aborted, closed, JSON.stringify(pipeline))
      release.resolve()
      await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
      assert.deepEqual(lib.session(story).log.nodes.get(anchor)!.motifs, closed ? undefined : [MOTIF])
    } finally {
      release.resolve()
      lib.abort()
      data.close()
    }
  }
})
