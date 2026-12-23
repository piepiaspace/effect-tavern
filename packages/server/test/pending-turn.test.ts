// The pending node at the server (#348): a story opened over the store turns what a run left pending into failed
// before it answers anything, and while a run is in flight every action but a skip of its stage answers Busy, so an
// act or a field set by hand is never lost under a turn's prose landing.
import { fake } from "@effect-tavern/provider"
import { chat } from "../../runtime/test/cards/index.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"

/** A library over `data` whose narration waits at a gate the test opens. */
const held = (data = open(":memory:")) => {
  const entered = Promise.withResolvers<void>()
  const opened = Promise.withResolvers<void>()
  const model = fake(async (o) => {
    const d = readStage(o)
    if (d.phase !== "narrate") return defaultAnswer(d)
    entered.resolve()
    await opened.promise
    return { text: "The tide turns." }
  })
  const lib = library({ data, model: () => model })
  return { lib, data, entered: entered.promise, open: () => opened.resolve() }
}

test("a story opened over a store where a run left its node pending opens it failed, and narrates it again", async () => {
  const first = held()
  const { lib, data } = first
  lib.cards.install(chat, { via: "file" })
  const id = lib.stories.create(chat.id)
  try {
    await Effect.runPromise(Stream.runDrain(lib.submit(id, { kind: "greet" })))
    void Effect.runFork(Stream.runDrain(lib.submit(id, { kind: "advance", input: { text: "Wait." } })))
    await first.entered
    const node = lib.session(id).log.head!
    assert.equal(lib.session(id).log.nodes.get(node)!.proseStatus, "pending")
    // the process is gone with its run: another library over the same database opens the story
    const next = held(data)
    next.open()
    const reopened = next.lib.session(id)
    assert.equal(reopened.log.nodes.get(node)!.proseStatus, "failed")
    const events = await Effect.runPromise(
      Stream.runCollect(next.lib.submit(id, { kind: "runStage", node, stage: "narrate" })),
    )
    assert.ok(!events.some((e) => e.kind === "error"))
    assert.deepEqual([reopened.log.nodes.get(node)!.proseStatus, reopened.log.nodes.size], ["generated", 2])
  } finally {
    first.open()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("a move sent with no line is attached to with its draft and its pending node", async () => {
  const { lib, data, entered, open: release } = held()
  lib.cards.install(chat, { via: "file" })
  const id = lib.stories.create(chat.id)
  try {
    await Effect.runPromise(Stream.runDrain(lib.submit(id, { kind: "greet" })))
    const drafts: unknown[] = [] // as each change lands, ahead of the first call
    const run = Effect.runPromise(
      Stream.runForEach(lib.submit(id, { kind: "advance", facts: "The bell rings." }), (e) =>
        Effect.sync(() => {
          if (e.kind === "change") drafts.push(lib.turn(id).attach()?.draft)
        }),
      ),
    )
    await entered
    assert.deepEqual(drafts[0], { parent: 0, input: { text: "" }, text: "" })
    release()
    await run
  } finally {
    release()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("while a run is in flight an act or a field set by hand answers Busy, and lands once it ends", async () => {
  const { lib, data, entered, open: release } = held()
  lib.cards.install(chat, { via: "file" })
  const id = lib.stories.create(chat.id)
  try {
    await Effect.runPromise(Stream.runDrain(lib.submit(id, { kind: "greet" })))
    const root = lib.session(id).log.head!
    const run = Effect.runPromise(Stream.runDrain(lib.submit(id, { kind: "advance", input: { text: "Wait." } })))
    await entered
    const node = lib.session(id).log.head!
    for (const action of [
      { kind: "act", node, action: { type: "wait" } },
      { kind: "setField", node, patches: [] },
      { kind: "setField", node: root, patches: [] },
    ])
      assert.throws(() => lib.submit(id, action), { _tag: "tavern/Busy" }, action.kind)
    release()
    await run
    assert.equal(lib.session(id).log.nodes.get(node)!.proseStatus, "generated")
    await Effect.runPromise(Stream.runDrain(lib.submit(id, { kind: "setField", node, patches: [] })))
  } finally {
    release()
    await Effect.runPromise(lib.close)
    data.close()
  }
})
