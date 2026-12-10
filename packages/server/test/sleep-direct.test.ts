import { fake, type FakeCall } from "@effect-tavern/provider"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import type { Turn } from "@effect-tavern/runtime/src/session.ts"
import { test, vi } from "vite-plus/test"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { collect } from "./helpers.ts"

/** Hold the first sleep-time call even after abort, so a late provider response really arrives. */
const holdingDirector = async () => {
  const entered = Promise.withResolvers<FakeCall>()
  const release = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const background = (call: FakeCall) => {
    const doc = readStage(call)
    return doc.phase === "direct" && Object.hasOwn(doc.schemas ?? {}, "beats")
  }
  const model = fake((call) => {
    if (background(call)) return { text: JSON.stringify({ nextDirection: "Open the west gate." }) }
    return defaultAnswer(readStage(call), { options: [] })
  })
  const sdk = model.model
  assert.ok(typeof sdk === "object" && sdk.specificationVersion === "v4")
  const generate = sdk.doGenerate.bind(sdk)
  let first = true
  sdk.doGenerate = async (call) => {
    if (!first || !background(call)) return generate(call)
    first = false
    entered.resolve(call)
    await release.promise
    const result = await generate(call)
    answered.resolve()
    return result
  }
  const card = { ...chat, director: { playbook: "The west gate is closed." } }
  const data = open(":memory:")
  const lib = library({ data, model: () => model })
  lib.cards.install(card, { via: "file" })
  const story = lib.stories.create(card.id)
  await collect(lib.submit(story, { kind: "greet" }))
  const s = lib.session(story)
  const root = s.log.head!
  await collect(lib.submit(story, { kind: "act", input: { text: "Wait by the gate." } }))
  const call = await entered.promise
  const anchor = s.log.head!
  assert.equal(lib.turn(story).busy, null)
  assert.equal(lib.stories.list()[0].preparing, anchor)
  return { lib, story, s, root, anchor, data, card, call, release, answered }
}

test("a rapid next turn and Stop preempt sleep-time work while the composer is free", async () => {
  for (const interrupt of ["input", "stop"] as const) {
    const { lib, story, s, anchor, data, call, release, answered } = await holdingDirector()
    try {
      if (interrupt === "stop") assert.equal(lib.stop(story), "halted")
      else {
        const events = await collect(lib.submit(story, { kind: "act", input: { text: "Leave at once." } }))
        assert.ok(events.every((e) => e.kind !== "error"))
        const child = s.log.nodes.get(s.log.head!)!
        assert.equal(child.parent, anchor)
        assert.equal(child.direction, undefined)
      }
      assert.equal(call.abortSignal?.aborted, true)
      release.resolve()
      await answered.promise
      await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
      assert.equal(s.log.nodes.get(anchor)!.notebook, undefined)
      assert.equal(
        data
          .store<Turn>(story)
          .read()!
          .nodes.find((t) => t.id === anchor)!.notebook,
        undefined,
      )
    } finally {
      release.resolve()
      lib.abort()
      data.close()
    }
  }
})

test("late notebook commits compare the captured branch and author guidance before writing", async () => {
  for (const change of ["none", "ancestor", "notebook", "playbook"] as const) {
    const { lib, story, s, root, anchor, data, card, release } = await holdingDirector()
    try {
      // Mutate directly so these cases exercise the commit guard independently of host preemption.
      if (change === "ancestor") s.setField(root, [{ op: "replace", path: "/bond", value: 4 }])
      if (change === "notebook") s.setNotebook(anchor, { nextDirection: "The player's plan." })
      if (change === "playbook") lib.cards.save(card.id, { ...card, director: { playbook: "Stay in the tower." } })
      release.resolve()
      await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
      const expected =
        change === "none" ? "Open the west gate." : change === "notebook" ? "The player's plan." : undefined
      assert.equal(s.detail(anchor).notebook?.nextDirection, expected)
      assert.equal(
        data
          .store<Turn>(story)
          .read()!
          .nodes.find((t) => t.id === anchor)!.notebook?.nextDirection,
        expected,
      )
    } finally {
      lib.abort()
      release.resolve()
      data.close()
    }
  }
})

test("a failing background preparation clears preparing cleanly without breaking the story", async () => {
  const card = { ...chat, director: { playbook: "The west gate is closed." } }
  const data = open(":memory:")
  const lib = library({
    data,
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        if (doc.phase === "direct" && Object.hasOwn(doc.schemas ?? {}, "beats")) throw new Error("upstream 503")
        return defaultAnswer(doc, { options: [] })
      }),
  })
  try {
    lib.cards.install(card, { via: "file" })
    const story = lib.stories.create(card.id)
    await collect(lib.submit(story, { kind: "greet" }))
    await collect(lib.submit(story, { kind: "act", input: { text: "Wait by the gate." } }))
    await vi.waitFor(() => assert.equal(lib.turn(story).preparing, undefined))
    assert.equal(lib.turn(story).busy, null)
    const next = await collect(lib.submit(story, { kind: "act", input: { text: "Try again." } }))
    assert.ok(next.every((e) => e.kind !== "error"))
  } finally {
    lib.abort()
    data.close()
  }
})
