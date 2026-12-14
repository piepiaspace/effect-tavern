import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { DREAM } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect } from "effect"
import { test, vi } from "vite-plus/test"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { host } from "../src/cli-host.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { play } from "../src/play.ts"
import { handle } from "../src/serve.ts"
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

test("a dream goes on under later turns and a Stop, one at a time, and re-triggers pendingDream when finished", async () => {
  const d = await dreaming()
  try {
    await collect(d.lib.submit(d.story, { kind: "act", input: { text: "Go on." } }))
    d.lib.stop(d.story)
    const s = d.lib.session(d.story)
    const child = s.log.head!
    assert.equal(s.log.nodes.get(child)!.parent, d.base)
    assert.equal(d.call.abortSignal?.aborted, false)
    assert.equal(d.dreams(), 1) // still one at a time while the first dream is in flight
    assert.throws(() => d.lib.turn(d.story).dream(child))
    d.release.resolve()
    await d.idle()
    assert.equal(d.dreams(), 2) // pendingDream re-triggered for child once base finished
    assert.equal(s.log.nodes.get(d.base)!.dreamt, true)
    assert.equal(s.log.nodes.get(child)!.dreamt, true)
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

test("dropping a pendingDream node before the active dream finishes prevents re-triggering it", async () => {
  const d = await dreaming()
  try {
    await collect(d.lib.submit(d.story, { kind: "act", input: { text: "Will drop." } }))
    const s = d.lib.session(d.story)
    const child = s.log.head!
    assert.equal(d.dreams(), 1)
    d.lib.drop(d.story, child)
    d.release.resolve()
    await d.idle()
    assert.equal(d.dreams(), 1)
    assert.equal(s.log.nodes.get(d.base)!.dreamt, true)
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

test("lib.drain awaits background dreaming naturally, and lib.close interrupts and awaits before DB close", async () => {
  // 1. lib.drain waits for the in-flight dream to finish and commit
  const d1 = await dreaming()
  try {
    let drained = false
    const draining = Effect.runPromise(d1.lib.drain).then(() => {
      drained = true
    })
    await Promise.resolve()
    assert.equal(drained, false)
    d1.release.resolve()
    await draining
    assert.equal(drained, true)
    assert.equal(d1.lib.session(d1.story).log.nodes.get(d1.base)!.dreamt, true)
  } finally {
    d1.release.resolve()
    await Effect.runPromise(d1.lib.close)
    d1.data.close()
  }

  // 2. lib.close interrupts the in-flight dream and waits for it to settle before data.close()
  const d2 = await dreaming()
  try {
    d2.release.resolve()
    await Effect.runPromise(d2.lib.close)
    assert.equal(d2.lib.turn(d2.story).activity.dreaming, undefined)
    d2.data.close()
  } finally {
    d2.release.resolve()
    d2.data.close()
  }
})

test("POST /nodes/:id/dream returns 404 for missing node, 400 for Rejected or misconfigured model, 200 non-blocking otherwise", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  const wire = handle(lib)
  try {
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id)
    const root = lib.session(story).greet({ text: "Fog." }).node!.id
    const postDream = (node: number) =>
      wire(
        new Request(`http://tavern/nodes/${node}/dream`, {
          method: "POST",
          headers: { "x-tavern-story": String(story) },
        }),
      )

    // Missing node -> 404
    const missing = await postDream(999)
    assert.equal(missing.status, 404)

    // Pre-flight model check: no model configured -> 400 no-model synchronously
    const noModel = await postDream(root)
    assert.equal(noModel.status, 400)
    assert.equal((await noModel.json()).code, "no-model")

    // Pre-flight model check: disabled provider -> 400 ConnectionError synchronously
    data.providers.put({
      id: ProviderId.make("p1"),
      name: "P1",
      enabled: false,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://example.com/v1" } },
      models: [{ id: ModelId.make("m1") }],
    })
    data.routing.write({ default: { provider: "p1", model: "m1" } })
    const disabled = await postDream(root)
    assert.equal(disabled.status, 400)
    assert.equal((await disabled.json()).code, "provider-disabled")
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }

  // With a working model: Rejected (greeting has no fresh turns) -> 400, valid turn -> 200 non-blocking
  const data2 = open(":memory:")
  const model = fake((call) => {
    if (fakeText(call.prompt.at(-1)!).endsWith(DREAM))
      return {
        text: JSON.stringify({ notes: [{ key: "地点/雾港", summary: "a port", body: "Foggy.", turnRefs: [1] }] }),
      }
    return defaultAnswer(readStage(call), { options: [] })
  })
  const lib2 = library({ data: data2, model: () => model })
  const wire2 = handle(lib2)
  try {
    lib2.cards.install(chat, { via: "file" })
    const story = lib2.stories.create(chat.id)
    const root = lib2.session(story).greet({ text: "" }).node!.id
    const postDream = (node: number) =>
      wire2(
        new Request(`http://tavern/nodes/${node}/dream`, {
          method: "POST",
          headers: { "x-tavern-story": String(story) },
        }),
      )

    const rejected = await postDream(root)
    assert.equal(rejected.status, 400)
    assert.equal((await rejected.json()).code, "rejected")

    await collect(lib2.submit(story, { kind: "act", input: { text: "Walk." } }))
    const turnNode = lib2.session(story).log.head!
    const ok = await postDream(turnNode)
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { dreaming: turnNode })
    await Effect.runPromise(lib2.drain)
    assert.equal(lib2.session(story).log.nodes.get(turnNode)!.dreamt, true)
    // Dreaming again on the same node with no new turns -> 400 rejected
    const again = await postDream(turnNode)
    assert.equal(again.status, 400)
    assert.equal((await again.json()).code, "rejected")
  } finally {
    await Effect.runPromise(lib2.close)
    data2.close()
  }
})

test("play /dream throws when dream fails mid-flight, and --input drains background work before returning", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {})
  const err = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    // 1. Mid-flight dream failure in /dream
    const data = open(":memory:")
    const failing = fake((call) => {
      if (fakeText(call.prompt.at(-1)!).endsWith(DREAM)) throw new Error("dream upstream boom")
      return defaultAnswer(readStage(call), { options: [] })
    })
    const lib = library({ data, model: () => failing })
    try {
      lib.cards.install(chat, { via: "file" })
      const story = lib.stories.create(chat.id)
      await collect(lib.submit(story, { kind: "greet" }))
      await collect(lib.submit(story, { kind: "act", input: { text: "Look around." } }))
      let drained = false
      const cli = {
        ...host(handle(lib)),
        drain: async () => {
          await Effect.runPromise(lib.drain)
          drained = true
        },
      }
      await assert.rejects(
        () => play(cli, String(story), { input: "/dream", jsonl: true }),
        /dream upstream boom|dream/,
      )
      assert.equal(drained, false)
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }

    // 2. Single-shot --input drains background work before exiting play()
    const d = await dreaming()
    try {
      let drained = false
      const drainEntered = Promise.withResolvers<void>()
      const cli = {
        ...host(handle(d.lib)),
        drain: async () => {
          drainEntered.resolve()
          await Effect.runPromise(d.lib.drain)
          drained = true
        },
      }
      const p = play(cli, String(d.story), { input: "/tree", jsonl: true })
      await drainEntered.promise
      assert.equal(drained, false)
      d.release.resolve()
      await p
      assert.equal(drained, true)
      assert.equal(d.lib.session(d.story).log.nodes.get(d.base)!.dreamt, true)
    } finally {
      d.release.resolve()
      await Effect.runPromise(d.lib.close)
      d.data.close()
    }
  } finally {
    log.mockRestore()
    err.mockRestore()
  }
})
