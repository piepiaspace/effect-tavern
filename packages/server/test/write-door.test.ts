// The story's one write door (runtime story-turn.ts `start`): every command decoded once, its revision checked before
// its node is resolved, then run, Busy and the revision gate the same for a drop and the player's dream as for a turn.
import { test } from "vite-plus/test"
import { Cause, Effect, Exit, Stream } from "effect"
import { Rejected } from "@effect-tavern/runtime/src/rejected.ts"
import assert from "node:assert/strict"
import { fake, type Model } from "@effect-tavern/provider"
import type { FakeCall } from "@effect-tavern/provider/src/fake.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Busy } from "@effect-tavern/runtime/src/story-turn.ts"
import { StaleRevision } from "@effect-tavern/runtime/src/revision.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { collect } from "./helpers.ts"

/** A library whose next narrate waits on `release` once it has told `entered`. */
const holding = () => {
  const base = fake((call) => {
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: "雨还在下。".repeat(40) } : defaultAnswer(doc)
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let hold = false
  const inner = base.model
  assert.ok(typeof inner !== "string" && inner.specificationVersion === "v4")
  const stream = inner.doStream.bind(inner)
  const gated: Model = {
    ...base,
    model: Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
      doStream: async (o: FakeCall) => {
        if (hold) {
          hold = false
          entered.resolve()
          await release.promise
        }
        return stream(o)
      },
    }),
  }
  const data = open(":memory:")
  const lib = library({ data, model: (phase) => (phase === "narrate" ? gated : base) })
  lib.cards.install(chat, { via: "file" })
  const story = lib.stories.create(chat.id)
  return { lib, data, story, entered, release, hold: () => void (hold = true) }
}

test("a dream asked while a turn is in flight is busy, and the session refuses one over prose still being written", async () => {
  const h = holding()
  try {
    await collect(h.lib.submit(h.story, { kind: "greet" }))
    await collect(h.lib.submit(h.story, { kind: "advance", input: { text: "等。" } }))
    h.hold()
    const running = collect(h.lib.submit(h.story, { kind: "advance", input: { text: "再等。" } }))
    await h.entered.promise
    const s = h.lib.session(h.story)
    const pending = s.log.head!
    assert.equal(s.log.nodes.get(pending)!.proseStatus, "pending")
    assert.throws(() => h.lib.submit(h.story, { kind: "dream", node: pending }), Busy)
    assert.throws(() => h.lib.submit(h.story, { kind: "dream" }), Busy)
    const exit = await Effect.runPromiseExit(Stream.runCollect(s.perform({ kind: "dream", node: pending })))
    assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) instanceof Rejected)
    assert.match(String(Exit.isFailure(exit) && Cause.squash(exit.cause)), /still being written/)
    h.release.resolve()
    await running
    assert.equal(s.log.nodes.get(pending)!.dreamt, undefined)
  } finally {
    h.release.resolve()
    h.lib.abort()
    h.data.close()
  }
})

test("the revision is checked before the node is resolved: a command on a story emptied meanwhile is stale", async () => {
  const h = holding()
  try {
    await collect(h.lib.submit(h.story, { kind: "greet" }))
    const s = h.lib.session(h.story)
    const seen = s.revision()
    await collect(h.lib.submit(h.story, { kind: "drop", node: s.log.head! }))
    assert.equal(s.log.head, null)
    assert.throws(() => h.lib.submit(h.story, { kind: "setField", patches: [], expectedRevision: seen }), StaleRevision)
    assert.throws(() => h.lib.submit(h.story, { kind: "dream", expectedRevision: seen }), StaleRevision)
  } finally {
    h.lib.abort()
    h.data.close()
  }
})

test("a drop decided on a story that has moved since is refused and drops nothing; on the current one it lands", async () => {
  const h = holding()
  try {
    await collect(h.lib.submit(h.story, { kind: "greet" }))
    await collect(h.lib.submit(h.story, { kind: "advance", input: { text: "一。" } }))
    const s = h.lib.session(h.story)
    const child = s.log.head!
    const seen = s.revision()
    await collect(h.lib.submit(h.story, { kind: "advance", input: { text: "二。" } }))
    const before = s.log.nodes.size
    assert.throws(() => h.lib.submit(h.story, { kind: "drop", node: child, expectedRevision: seen }), StaleRevision)
    assert.equal(s.log.nodes.size, before)
    const dropped = await collect(h.lib.submit(h.story, { kind: "drop", node: child, expectedRevision: s.revision() }))
    assert.ok(dropped.some((e) => e.kind === "change" && e.dropped?.includes(child)))
    assert.equal(s.log.nodes.size, before - 2)
  } finally {
    h.lib.abort()
    h.data.close()
  }
})
