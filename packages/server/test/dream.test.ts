import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { DREAM } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { test, vi } from "vite-plus/test"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { collect } from "./helpers.ts"

const LONG = "雾港的夜里，她数着出口。".repeat(700)

/** A story whose first long turn has started a dream, held at its request. */
const dreaming = async () => {
  const entered = Promise.withResolvers<FakeCall>()
  const release = Promise.withResolvers<void>()
  let dreams = 0
  const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)
  const model = fake((call) => {
    if (isDream(call))
      return {
        text: JSON.stringify({ notes: [{ key: "地点/雾港", summary: "a port", body: "It floods.", turnRefs: [1] }] }),
      }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: LONG } : defaultAnswer(doc, { options: [] })
  })
  const sdk = model.model
  assert.ok(typeof sdk === "object" && sdk.specificationVersion === "v4")
  const generate = sdk.doGenerate.bind(sdk)
  sdk.doGenerate = async (call) => {
    if (isDream(call)) {
      dreams++
      entered.resolve(call)
      await release.promise
    }
    return generate(call)
  }
  const data = open(":memory:")
  const lib = library({ data, model: () => model })
  lib.cards.install(chat, { via: "file" })
  const story = lib.stories.create(chat.id)
  await collect(lib.submit(story, { kind: "greet" }))
  const root = lib.session(story).log.head!
  await collect(lib.submit(story, { kind: "act", input: { text: "Wait." } }))
  const call = await entered.promise
  const base = lib.session(story).log.head!
  assert.equal(lib.stories.list()[0].dreaming, base)
  const idle = () => vi.waitFor(() => assert.equal(lib.turn(story).activity.dreaming, undefined))
  return { data, lib, story, root, base, call, release, idle, dreams: () => dreams }
}

/** Whether a live node still names the dreamt body. */
const held = (d: Awaited<ReturnType<typeof dreaming>>) =>
  d.data.evidence(d.story).readNoteBodies([hashUtf8("It floods.")]).size

test("a dream goes on under later turns and a Stop, one at a time, and lands on its own node", async () => {
  const d = await dreaming()
  try {
    await collect(d.lib.submit(d.story, { kind: "act", input: { text: "Go on." } }))
    d.lib.stop(d.story)
    const s = d.lib.session(d.story)
    const child = s.log.head!
    assert.equal(s.log.nodes.get(child)!.parent, d.base)
    assert.equal(d.call.abortSignal?.aborted, false)
    assert.equal(d.dreams(), 1) // the second long turn crossed the threshold too
    assert.throws(() => d.lib.turn(d.story).dream(child))
    d.release.resolve()
    await d.idle()
    assert.equal(s.log.nodes.get(d.base)!.dreamt, true)
    assert.equal(s.log.nodes.get(child)!.noteOps, undefined)
    assert.equal(s.note(child, "地点/雾港").body, "It floods.")
    assert.equal(held(d), 1)
    d.lib.drop(d.story, d.root)
    assert.equal(held(d), 0)
  } finally {
    d.release.resolve()
    d.lib.abort()
    d.data.close()
  }
})

test("dropping the dream's node, or closing the story, ends it; dropping another branch does not", async () => {
  for (const how of ["drop", "abort", "other"] as const) {
    const d = await dreaming()
    try {
      if (how === "other") {
        await collect(d.lib.submit(d.story, { kind: "act", input: { text: "Aside." } }))
        d.lib.drop(d.story, d.lib.session(d.story).log.head!)
      } else if (how === "drop") d.lib.drop(d.story, d.root)
      else d.lib.abort()
      await vi.waitFor(() => assert.equal(d.call.abortSignal?.aborted, how !== "other"))
      d.release.resolve()
      await d.idle()
      assert.equal(held(d), how === "other" ? 1 : 0)
    } finally {
      d.release.resolve()
      d.lib.abort()
      d.data.close()
    }
  }
})
