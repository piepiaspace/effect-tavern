import { laid } from "@effect-tavern/runtime/support/perform.ts"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { DREAM, HANDOFF } from "@effect-tavern/runtime/src/context-engine/prompts.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { StoryPatchPayload } from "@effect-tavern/runtime/src/api.ts"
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
import { Busy } from "@effect-tavern/runtime/src/story-turn.ts"

// one scene past a dream's 16000 fresh tokens on its own (about 21000); two pass the default 128K policy's prewarm
const LONG = "雾港的夜里，她数着出口。".repeat(1400)
const isDream = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(DREAM)
const isHandoff = (call: FakeCall) => fakeText(call.prompt.at(-1)!).endsWith(HANDOFF)
type StoryPatch = typeof StoryPatchPayload.Type

/** A story whose first long turn has started a dream, held at its request. `policy`: the story's own, set before its
 *  first turn; `card`: the card it is on. */
const dreaming = async ({ card = chat, policy }: { card?: Card; policy?: PipelinePolicy } = {}) => {
  const entered = Promise.withResolvers<FakeCall>()
  const release = Promise.withResolvers<void>()
  let dreams = 0
  let handoffs = 0
  const model = fake((call) => {
    if (isHandoff(call)) return { text: JSON.stringify({ handoff: "They wait by the flooded port." }) }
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
    if (isHandoff(call)) handoffs++
    if (isDream(call)) {
      dreams++
      entered.resolve(call)
      await release.promise
    }
    return generate(call)
  }
  const data = open(":memory:")
  const lib = library({ data, model: () => model })
  lib.cards.install(card, { via: "file" })
  const story = lib.stories.create(card.id)
  if (policy) lib.stories.patch(story, { policy })
  await collect(lib.submit(story, { kind: "greet" }))
  const root = lib.session(story).log.head!
  await collect(lib.submit(story, { kind: "advance", input: { text: "Wait." } }))
  const call = await entered.promise
  const base = lib.session(story).log.head!
  assert.equal(lib.stories.list()[0].keeping, base)
  const idle = () => vi.waitFor(() => assert.equal(lib.turn(story).activity.keeping, undefined))
  return { data, lib, story, root, base, call, release, idle, dreams: () => dreams, handoffs: () => handoffs }
}

/** Whether a live node still names the dreamt body. */
const held = (d: Awaited<ReturnType<typeof dreaming>>) =>
  d.data.evidence(d.story).readNoteBodies([hashUtf8("It floods.")]).size

test("a dream goes on under later turns and a Stop, one at a time; the node it held back gets its handoff, then its dream", async () => {
  const d = await dreaming()
  try {
    await collect(d.lib.submit(d.story, { kind: "advance", input: { text: "Go on." } }))
    d.lib.stop(d.story)
    const s = d.lib.session(d.story)
    const child = s.log.head!
    assert.equal(s.log.nodes.get(child)!.parent, d.base)
    assert.equal(d.call.abortSignal?.aborted, false)
    assert.equal(d.dreams(), 1) // still one at a time while the first dream is in flight
    assert.equal(d.handoffs(), 0) // the child's window passed its prewarm mark, and waits its turn too
    assert.throws(() => d.lib.submit(d.story, { kind: "dream", node: child }), Busy)
    d.release.resolve()
    await d.idle()
    // once base finished: the child's handoff first, then the child is checked again, for its dream
    assert.equal(d.handoffs(), 1)
    assert.equal(d.dreams(), 2)
    assert.equal(s.log.nodes.get(d.base)!.dreamt, true)
    assert.equal(s.log.nodes.get(d.base)!.handoff, undefined)
    assert.equal(s.log.nodes.get(child)!.handoff, "They wait by the flooded port.")
    assert.equal(s.log.nodes.get(child)!.dreamt, true)
    assert.equal(s.note(child, "地点/雾港").body, "It floods.")
    assert.equal(held(d), 1)
    await collect(d.lib.submit(d.story, { kind: "drop", node: d.root }))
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
    await collect(d.lib.submit(d.story, { kind: "advance", input: { text: "Will drop." } }))
    const s = d.lib.session(d.story)
    const child = s.log.head!
    assert.equal(d.dreams(), 1)
    await collect(d.lib.submit(d.story, { kind: "drop", node: child }))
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
        await collect(d.lib.submit(d.story, { kind: "advance", input: { text: "Aside." } }))
        await collect(d.lib.submit(d.story, { kind: "drop", node: d.lib.session(d.story).log.head! }))
      } else if (how === "drop") await collect(d.lib.submit(d.story, { kind: "drop", node: d.root }))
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
    assert.equal(d2.lib.turn(d2.story).activity.keeping, undefined)
    d2.data.close()
  } finally {
    d2.release.resolve()
    d2.data.close()
  }
})

test("the dream command: a missing model refuses it at the door, nothing to keep is its stream's refusal, a dream streams to its end", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  const wire = handle(lib)
  try {
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id)
    const root = laid(lib.session(story), { text: "Fog." }).node!.id
    const postDream = (node: number) =>
      wire(
        new Request("http://tavern/", {
          method: "POST",
          headers: { "x-tavern-story": String(story), "content-type": "application/json" },
          body: JSON.stringify({ kind: "dream", node }),
        }),
      )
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

  const data2 = open(":memory:")
  const model = fake((call) => {
    if (fakeText(call.prompt.at(-1)!).endsWith(DREAM))
      return {
        text: JSON.stringify({ notes: [{ key: "地点/雾港", summary: "a port", body: "Foggy.", turnRefs: [1] }] }),
      }
    return defaultAnswer(readStage(call), { options: [] })
  })
  const lib2 = library({ data: data2, model: () => model })
  try {
    lib2.cards.install(chat, { via: "file" })
    const story = lib2.stories.create(chat.id)
    const root = laid(lib2.session(story), { text: "" }).node!.id
    const refusal = async (node: number) =>
      (await collect(lib2.submit(story, { kind: "dream", node }))).flatMap((e) => (e.kind === "error" ? [e.code] : []))
    assert.deepEqual(await refusal(999), ["rejected"])
    assert.deepEqual(await refusal(root), ["rejected"]) // the greeting: nothing since notes were last kept
    await collect(lib2.submit(story, { kind: "advance", input: { text: "Walk." } }))
    const turnNode = lib2.session(story).log.head!
    const kept = await collect(lib2.submit(story, { kind: "dream", node: turnNode }))
    assert.ok(kept.some((e) => e.kind === "change") && kept.every((e) => e.kind !== "error"))
    assert.equal(lib2.session(story).log.nodes.get(turnNode)!.dreamt, true)
    assert.deepEqual(await refusal(turnNode), ["rejected"]) // again with no new turns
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
      await collect(lib.submit(story, { kind: "advance", input: { text: "Look around." } }))
      let drained = false
      const cli = {
        ...host(handle(lib)),
        drain: async () => {
          await Effect.runPromise(lib.drain)
          drained = true
        },
      }
      await assert.rejects(() => play(cli, String(story), { input: "/dream", jsonl: true }), /story \d+ · direct/)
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

test("a story policy that closes dream ends the dream in flight, unwritten; one that leaves it open does not", async () => {
  const off: Card = { ...chat, pipeline: { dream: false } }
  const cases: readonly (readonly [Card, PipelinePolicy | undefined, readonly StoryPatch[], boolean])[] = [
    [
      chat,
      undefined,
      [{ policy: { dream: true } }, { policy: null }, { policy: { lookup: false } }, { title: "雾港" }],
      false,
    ],
    [chat, undefined, [{ policy: { dream: false } }], true],
    // a closed offstage closes dream with it (plan.ts)
    [chat, undefined, [{ policy: { offstage: false } }], true],
    // the story dreams over its card's no; handed back to the card, it stops
    [off, { dream: true }, [{ policy: { dream: true, record: false } }], false],
    [off, { dream: true }, [{ policy: null }], true],
  ]
  for (const [card, own, patches, ends] of cases) {
    const d = await dreaming({ card, ...(own && { policy: own }) })
    const label = JSON.stringify([card.pipeline, own, patches])
    try {
      for (const patch of patches) {
        const row = d.lib.stories.patch(d.story, patch)
        if (patch.policy !== undefined) assert.deepEqual(row.policy, patch.policy, label)
        assert.equal(row.keeping, ends ? undefined : d.base, label)
      }
      await vi.waitFor(() => assert.equal(d.call.abortSignal?.aborted, ends, label))
      d.release.resolve()
      await d.idle()
      assert.equal(held(d), ends ? 0 : 1, label)
      assert.equal(d.lib.session(d.story).log.nodes.get(d.base)!.dreamt, ends ? undefined : true, label)
      assert.equal(d.dreams(), 1, label)
    } finally {
      d.release.resolve()
      d.lib.abort()
      d.data.close()
    }
  }
})

test("a story that does not dream still keeps its window's handoff at the prewarm mark; one that dreams keeps both", async () => {
  for (const own of [false, true]) {
    const asked: string[] = []
    const model = fake((call) => {
      if (isHandoff(call))
        return (asked.push("handoff"), { text: JSON.stringify({ handoff: "They wait by the port." }) })
      if (isDream(call))
        return (
          asked.push("dream"),
          {
            text: JSON.stringify({
              notes: [{ key: "地点/雾港", summary: "a port", body: "It floods.", turnRefs: [1] }],
            }),
          }
        )
      const doc = readStage(call)
      return doc.phase === "narrate" ? { text: LONG } : defaultAnswer(doc, { options: [] })
    })
    const data = open(":memory:")
    const lib = library({ data, model: () => model })
    try {
      // a ceiling of 9600: prewarm at 6400 tokens, which the first long scene passes
      data.routing.write({ budget: { ceiling: 9600 } })
      lib.cards.install(chat, { via: "file" })
      const story = lib.stories.create(chat.id)
      lib.stories.patch(story, { policy: { dream: own } })
      await collect(lib.submit(story, { kind: "greet" }))
      await collect(lib.submit(story, { kind: "advance", input: { text: "Wait." } }))
      const base = lib.session(story).log.head!
      await Effect.runPromise(lib.drain)
      assert.equal(lib.turn(story).activity.keeping, undefined)
      const node = lib.session(story).log.nodes.get(base)!
      assert.deepEqual(asked, own ? ["handoff", "dream"] : ["handoff"])
      assert.equal(node.handoff, "They wait by the port.")
      assert.equal(node.dreamt, own ? true : undefined)
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }
})

test("saving a card whose pipeline closes dream stops an active dream on stories that do not open it themselves", async () => {
  for (const [pipeline, own, stops] of [
    [{ dream: false }, undefined, true],
    [{ dream: false }, { dream: true }, false],
    [{ offstage: false }, undefined, true],
    [{ offstage: false }, { dream: true }, true], // the story's dream needs an open offstage
    [{ record: false }, undefined, false],
  ] as const) {
    const d = await dreaming({ card: chat, ...(own && { policy: own }) })
    try {
      const { card } = d.lib.cards.whole(chat.id)
      d.lib.cards.save(chat.id, { ...card, pipeline })
      assert.equal(d.lib.turn(d.story).activity.keeping, stops ? undefined : d.base)
      await vi.waitFor(() => assert.equal(d.call.abortSignal?.aborted, stops))
      d.release.resolve()
      await d.idle()
      assert.equal(held(d), stops ? 0 : 1)
    } finally {
      d.release.resolve()
      d.lib.abort()
      d.data.close()
    }
  }
})

test("automatic dreaming drains successive 32k prefixes and stops below threshold; manual dream drains through base even when dreaming is off", async () => {
  const data = open(":memory:")
  const asked: string[] = []
  const model = fake((call) => {
    if (isHandoff(call)) return { text: JSON.stringify({ handoff: "Handoff." }) }
    if (isDream(call)) {
      const prompt = call.prompt.map(fakeText).join("\n")
      asked.push(prompt)
      const turnId = Number(/<turn id="(\d+)">/.exec(prompt)![1])
      return {
        text: JSON.stringify({
          notes: [{ key: `scene/${turnId}`, summary: "s", body: `body ${turnId}`, turnRefs: [turnId] }],
        }),
      }
    }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: "尾声" } : defaultAnswer(doc, { options: [] })
  })
  const lib = library({ data, model: () => model })
  try {
    lib.cards.install(chat, { via: "file" })
    // 1. Automatic background drain stops once the remaining tail at `autoBase` falls below 16k tokens.
    const autoStory = lib.stories.create(chat.id)
    const autoSession = lib.session(autoStory)
    const a1 = laid(autoSession, { text: "ONE" + LONG }).node!.id
    const a2 = laid(autoSession, { text: "TWO" + LONG }, a1).node!.id
    laid(autoSession, { text: "雨".repeat(25600) }, a2)
    await collect(lib.submit(autoStory, { kind: "advance", input: { text: "收束" } }))
    await Effect.runPromise(lib.drain)
    const autoBase = autoSession.log.head!
    const a3 = autoSession.log.nodes.get(autoBase)!.parent!
    assert.deepEqual(
      asked.map((p) => [...p.matchAll(/<turn id="(\d+)">/g)].map((m) => Number(m[1]))),
      [[a1], [a2], [a3]],
    )
    assert.equal(autoSession.log.nodes.get(autoBase)!.dreamt, undefined)
    for (const id of [a1, a2, a3]) {
      assert.equal(autoSession.log.nodes.get(id)!.dreamt, true)
      assert.equal(autoSession.note(autoBase, `scene/${id}`).body, `body ${id}`)
    }

    // 2. The player's dream command preserves `asked = true` across every slice up to `base`, even with story dreaming off.
    asked.length = 0
    const manualStory = lib.stories.create(chat.id)
    lib.stories.patch(manualStory, { policy: { dream: false } })
    const s = lib.session(manualStory)
    const first = laid(s, { text: "ONE" + LONG }).node!.id
    const second = laid(s, { text: "TWO" + LONG }, first).node!.id
    const third = laid(s, { text: "雨".repeat(25600) }, second).node!.id
    const base = laid(s, { text: "尾声" }, third).node!.id
    await collect(lib.submit(manualStory, { kind: "dream", node: base }))
    await Effect.runPromise(lib.drain)
    assert.deepEqual(
      asked.map((p) => [...p.matchAll(/<turn id="(\d+)">/g)].map((m) => Number(m[1]))),
      [[first], [second], [third], [base]],
    )
    for (const id of [first, second, third, base]) {
      assert.equal(s.log.nodes.get(id)!.dreamt, true)
      assert.equal(s.log.nodes.get(id)!.noteOps?.length, 1)
      assert.equal(s.note(base, `scene/${id}`).body, `body ${id}`)
    }
    assert.equal(s.log.head, base)
    assert.equal(lib.turn(manualStory).activity.keeping, undefined)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("automatic failure suppresses the next short turn and a manual dream runs immediately", async () => {
  const data = open(":memory:")
  let attempts = 0
  let long = true
  const model = fake((call) => {
    if (isDream(call)) return { text: ++attempts === 1 ? "invalid" : "{}" }
    if (isHandoff(call)) return { text: '{"handoff":"Handoff."}' }
    const doc = readStage(call)
    return doc.phase === "narrate" ? { text: long ? LONG : "short" } : defaultAnswer(doc, { options: [] })
  })
  const lib = library({ data, model: () => model })
  try {
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id)
    await collect(lib.submit(story, { kind: "greet" }))
    for (const text of ["first", "second"]) {
      await collect(lib.submit(story, { kind: "advance", input: { text } }))
      await Effect.runPromise(lib.drain)
      assert.equal(attempts, 1)
      long = false
    }
    const s = lib.session(story)
    const base = s.log.head!
    assert.equal(s.log.nodes.get(base)!.dreamt, undefined)
    await collect(lib.submit(story, { kind: "dream", node: base }))
    await Effect.runPromise(lib.drain)
    assert.equal(attempts, 2)
    assert.equal(s.log.nodes.get(base)!.dreamt, true)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})
