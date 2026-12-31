import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { mcpDouble } from "@effect-tavern/runtime/support/mcp-double.ts"
import {
  CardId,
  ExternalMcpId,
  HatId,
  ModelId,
  PackId,
  ProductId,
  ProviderId,
  SecretId,
} from "@effect-tavern/runtime/src/ids.ts"
import { productChoiceKey, resolveWithTrace, type Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { call as toolCall } from "./chat-driver.ts"
import { collect, withServer } from "./helpers.ts"

const canned = {
  notes: "N",
  options: ["A", "B", "C", "D"],
  inner: "Quiet thought",
  director_note: "Camera pans left",
  people: [],
  scene: { place: "Hall", present: [] },
}

const makeSharedPack = (extra: Partial<Layer> = {}): Layer => ({
  id: PackId.make("writing"),
  name: "Shared Writing",
  entries: [
    { id: "pov.first", tag: "perspective", activation: "always", text: "POV_FIRST_MARKER", enabled: true },
    { id: "pov.third", tag: "perspective", activation: "always", text: "POV_THIRD_MARKER", enabled: false },
    { id: "shared.tone", activation: "always", text: "PACK_BODY_V1", enabled: true },
  ],
  theaters: [
    {
      id: ProductId.make("options"),
      on: true,
      trigger: "turn",
      text: "PACK_OPT_V1",
      schema: { type: "array", items: { type: "string" } },
      surface: "composer",
    },
  ],
  ...extra,
})

const cardWithInner = () => ({
  ...chat,
  id: CardId.make("shared-card"),
  title: "Shared Card",
  theaters: [
    {
      id: ProductId.make("inner"),
      on: true,
      trigger: "turn" as const,
      text: "Inner monologue",
      schema: { type: "string" },
    },
  ],
})

test("1. two stories on the same card & shared pack choose different POV, products, and narrator {model, hat} without cross-talk; card preview stays storyless", async () => {
  const data = open(":memory:")
  const requests: Array<{ model: string; body: string }> = []
  const stub = Bun.serve({
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      const parsed = JSON.parse(raw) as { model: string; stream?: boolean; messages: unknown[] }
      requests.push({ model: parsed.model, body: raw })
      const content = raw.includes("Inner monologue")
        ? JSON.stringify({ inner: "Quiet thought" })
        : raw.includes("POV_FIRST_MARKER")
          ? "FIRST_PROSE"
          : raw.includes("POV_THIRD_MARKER")
            ? "THIRD_PROSE"
            : JSON.stringify(canned)
      if (parsed.stream) {
        const sse =
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
          `data: [DONE]\n\n`
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({
        id: "c1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      })
    },
  })

  const lib = library({ data })
  try {
    data.secrets.put({ id: SecretId.make("k"), name: "k", type: "api_key", value: "sk-test" })
    data.providers.put({
      id: ProviderId.make("prov"),
      name: "Prov",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: `http://127.0.0.1:${stub.port}/v1` } },
      secret: SecretId.make("k"),
      models: [
        { id: ModelId.make("host-model"), capabilities: { tools: false, structured: "json" } },
        { id: ModelId.make("story-b-model"), capabilities: { tools: false, structured: "json" } },
      ],
    })
    lib.hats.put({
      id: HatId.make("host-hat"),
      name: "Host Hat",
      narrate: { tail: [{ role: "system", text: "HOST_HAT_MARKER" }] },
    })
    lib.hats.put({
      id: HatId.make("alt-hat"),
      name: "Alt Hat",
      narrate: { tail: [{ role: "system", text: "ALT_HAT_MARKER" }] },
    })
    lib.agents.set("builtin:narrator", {
      works: {
        narrate: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("host-model") },
          hat: HatId.make("host-hat"),
        },
      },
    })
    lib.agents.set("builtin:worldkeeper", {
      works: {
        product: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("host-model") },
        },
      },
    })

    const card = {
      ...cardWithInner(),
      pipeline: { lookup: false, polish: false, record: false, offstage: false, dream: false },
    }
    lib.cards.install(card, { via: "file" })
    lib.packs.put({ ...makeSharedPack(), default: true })

    await withServer(lib, async (base) => {
      const preview = async (body: unknown) => {
        const res = await fetch(`${base}/preview`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        const json = await res.json()
        assert.equal(res.status, 200, JSON.stringify(json))
        return json as PreviewNarrateResult
      }

      // Pre-story draft preview (`facet: "card"`) reflects draft choices WITHOUT creating any story in SQLite!
      const draftPrev = await preview({
        facet: "card",
        cardId: card.id,
        choices: {
          pack: PackId.make("writing"),
          palette: { perspective: "pov.third" },
          narrator: {
            model: { provider: ProviderId.make("prov"), model: ModelId.make("story-b-model") },
            hat: null,
          },
        },
      })
      assert.equal(lib.stories.list().length, 0)
      const draftMessages = JSON.stringify(draftPrev.messages)
      assert.ok(draftMessages.includes("POV_THIRD_MARKER"), `draftMessages=${draftMessages}`)
      assert.ok(!draftMessages.includes("POV_FIRST_MARKER"))
      assert.ok(!draftMessages.includes("HOST_HAT_MARKER"))
      assert.equal(draftPrev.connection.modelId, "story-b-model")
      assert.equal(draftPrev.connection.hatId, undefined)

      // Story A: pov.first, host model + host hat, inner auto
      const storyA = lib.stories.create(card.id, {
        pack: PackId.make("writing"),
        palette: { perspective: "pov.first" },
        products: { [productChoiceKey("card", "inner")]: "auto", [productChoiceKey("writing", "options")]: "off" },
      })
      // Story B: pov.third, story-b-model + NO hat, inner manual
      const storyB = lib.stories.create(card.id, {
        pack: PackId.make("writing"),
        palette: { perspective: "pov.third" },
        products: { [productChoiceKey("card", "inner")]: "manual", [productChoiceKey("writing", "options")]: "off" },
        narrator: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("story-b-model") },
          hat: null,
        },
      })

      // Story preview matches Story B's choices
      const storyBPrev = await preview({ facet: "story", storyId: storyB })
      assert.ok(JSON.stringify(storyBPrev.messages).includes("POV_THIRD_MARKER"))
      assert.ok(!JSON.stringify(storyBPrev.messages).includes("HOST_HAT_MARKER"))
      assert.equal(storyBPrev.connection.modelId, "story-b-model")

      // CardView exposes choices accurately
      const viewA = lib.storyView(storyA)
      const viewB = lib.storyView(storyB)
      assert.equal(viewA.choices.palette.perspective, "pov.first")
      assert.equal(viewA.choices.narrator, undefined)
      assert.equal(viewB.choices.palette.perspective, "pov.third")
      assert.equal(viewB.choices.narrator?.model?.model, "story-b-model")
      assert.equal(viewB.choices.narrator?.hat, null)

      // Run Story A and Story B concurrently against the same shared Writing Pack!
      requests.length = 0
      const [evA, evB] = await Promise.all([
        collect(lib.submit(storyA, { kind: "advance", input: { text: "Hello A" } })),
        collect(lib.submit(storyB, { kind: "advance", input: { text: "Hello B" } })),
      ])
      assert.ok(
        evA.every((e) => e.kind !== "error"),
        JSON.stringify(evA.filter((e) => e.kind === "error")),
      )
      assert.ok(
        evB.every((e) => e.kind !== "error"),
        JSON.stringify(evB.filter((e) => e.kind === "error")),
      )

      const narrateA = requests.find((r) => r.body.includes("Hello A") && r.body.includes("POV_FIRST_MARKER"))
      const narrateB = requests.find((r) => r.body.includes("Hello B") && r.body.includes("POV_THIRD_MARKER"))
      assert.ok(narrateA, "Story A narrate received POV_FIRST_MARKER")
      assert.ok(narrateB, "Story B narrate received POV_THIRD_MARKER")
      assert.equal(narrateA.model, "host-model")
      assert.ok(narrateA.body.includes("HOST_HAT_MARKER"))
      assert.ok(!narrateA.body.includes("POV_THIRD_MARKER"))

      assert.equal(narrateB.model, "story-b-model")
      assert.ok(!narrateB.body.includes("HOST_HAT_MARKER"), "hat: null silences host hat")
      assert.ok(!narrateB.body.includes("POV_FIRST_MARKER"))

      // Story A ran `inner` (auto), Story B skipped `inner` (manual)
      const nodeA = lib.session(storyA).log.nodes.get(lib.session(storyA).log.head!)!
      const nodeB = lib.session(storyB).log.nodes.get(lib.session(storyB).log.head!)!
      assert.ok(nodeA.theaters?.inner !== undefined)
      assert.equal(nodeB.theaters?.inner, undefined)

      // Patch Story B narrator to alt-hat and verify next turn wears ALT_HAT_MARKER
      lib.stories.patch(storyB, {
        narrator: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("story-b-model") },
          hat: HatId.make("alt-hat"),
        },
      })
      requests.length = 0
      await collect(lib.submit(storyB, { kind: "advance", input: { text: "With alt hat" } }))
      const altReq = requests.find((r) => r.body.includes("With alt hat"))
      assert.ok(altReq?.body.includes("ALT_HAT_MARKER"))
    })
  } finally {
    await Effect.runPromise(lib.close)
    void stub.stop(true)
    data.close()
  }
})

test("2. single-Run entry freeze isolates an in-flight turn from mid-run Writing Pack, Hat, and global model edits; next turn adopts them", async () => {
  const data = open(":memory:")
  const narrateDone = Promise.withResolvers<void>()
  const releasePolish = Promise.withResolvers<void>()
  let holdFirstPolish = true
  const seen: Array<{ model: string; stage: string; text: string }> = []

  const stub = Bun.serve({
    port: 0,
    async fetch(req) {
      const raw = await req.text()
      const parsed = JSON.parse(raw) as { model: string; stream?: boolean; messages: Array<{ content: unknown }> }
      const full = JSON.stringify(parsed.messages)
      const isTheater = full.includes("PACK_OPT_V")
      const isPolish = !isTheater && (full.includes("<target ") || full.includes("HAT_POLISH_"))
      const stage = isTheater ? "theater" : isPolish ? "polish" : "narrate"
      if (stage === "polish" && holdFirstPolish) {
        holdFirstPolish = false
        narrateDone.resolve()
        await releasePolish.promise
      }
      seen.push({ model: parsed.model, stage, text: full })
      let content = "城门不是开着而是关着。".repeat(30)
      if (stage === "polish") {
        const ids = [...full.matchAll(/id=\\?"([^"\\]+)\\?"/g)].map((m) => m[1])
        content = JSON.stringify(Object.fromEntries((ids.length ? ids : ["t1"]).map((id) => [id, "城门紧闭。"])))
      }
      if (stage === "theater") content = JSON.stringify({ options: ["A", "B"] })
      if (parsed.stream) {
        const sse =
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
          `data: [DONE]\n\n`
        return new Response(sse, { headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({
        id: "c1",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      })
    },
  })

  const lib = library({ data })
  try {
    data.secrets.put({ id: SecretId.make("k"), name: "k", type: "api_key", value: "sk-test" })
    data.providers.put({
      id: ProviderId.make("prov"),
      name: "Prov",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: `http://127.0.0.1:${stub.port}/v1` } },
      secret: SecretId.make("k"),
      models: [
        { id: ModelId.make("m-v1"), capabilities: { tools: false, structured: "json" } },
        { id: ModelId.make("m-v2"), capabilities: { tools: false, structured: "json" } },
      ],
    })
    lib.hats.put({
      id: HatId.make("polish-hat"),
      name: "Polish Hat",
      review: { head: [{ role: "system", text: "HAT_POLISH_V1" }] },
    })
    lib.hats.put({
      id: HatId.make("narrate-hat"),
      name: "Narrate Hat",
      narrate: { tail: [{ role: "system", text: "HAT_NARRATE_V1" }] },
    })
    lib.agents.set("builtin:narrator", {
      works: {
        narrate: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("m-v1") },
          hat: HatId.make("narrate-hat"),
        },
        polish: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("m-v1") },
          hat: HatId.make("polish-hat"),
        },
      },
    })
    lib.agents.set("builtin:worldkeeper", {
      works: {
        product: { model: { provider: ProviderId.make("prov"), model: ModelId.make("m-v1") } },
      },
    })

    const card = {
      ...chat,
      id: CardId.make("freeze-card"),
      lexicon: [{ id: "cliche", pattern: "不是.{0,18}?而是", tag: "cliche" as const }],
      pipeline: { lookup: false, record: false, offstage: false, dream: false },
    }
    lib.cards.install(card, { via: "file" })
    lib.packs.put({ ...makeSharedPack(), default: true })

    const storyA = lib.stories.create(card.id)
    const storyB = lib.stories.create(card.id)

    // Start Run 1 on Story A — pauses right as polish begins (after narrate finished)
    const run1Promise = collect(lib.submit(storyA, { kind: "advance", input: { text: "Turn 1" } }))
    await narrateDone.promise

    // Mid-run edits: mutate shared pack prompt + theater prompt, polish & narrate hats, and global models to V2!
    lib.packs.put({
      ...makeSharedPack(),
      entries: [
        { id: "pov.first", tag: "perspective", activation: "always", text: "POV_FIRST_MARKER", enabled: true },
        { id: "shared.tone", activation: "always", text: "PACK_BODY_V2", enabled: true },
      ],
      theaters: [
        {
          id: ProductId.make("options"),
          on: true,
          trigger: "turn",
          text: "PACK_OPT_V2",
          schema: { type: "array", items: { type: "string" } },
          surface: "composer",
        },
      ],
    })
    lib.hats.put({
      id: HatId.make("polish-hat"),
      name: "Polish Hat",
      review: { head: [{ role: "system", text: "HAT_POLISH_V2" }] },
    })
    lib.hats.put({
      id: HatId.make("narrate-hat"),
      name: "Narrate Hat",
      narrate: { tail: [{ role: "system", text: "HAT_NARRATE_V2" }] },
    })
    lib.agents.set("builtin:narrator", {
      works: {
        narrate: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("m-v2") },
          hat: HatId.make("narrate-hat"),
        },
        polish: {
          model: { provider: ProviderId.make("prov"), model: ModelId.make("m-v2") },
          hat: HatId.make("polish-hat"),
        },
      },
    })
    lib.agents.set("builtin:worldkeeper", {
      works: {
        product: { model: { provider: ProviderId.make("prov"), model: ModelId.make("m-v2") } },
      },
    })

    // Let Run 1 finish its remaining stages (polish + theater)
    releasePolish.resolve()
    const run1Events = await run1Promise
    assert.ok(run1Events.every((e) => e.kind !== "error"))

    const run1Polish = seen.find((s) => s.stage === "polish")
    const run1Theater = seen.find((s) => s.stage === "theater")
    assert.ok(run1Polish, "Run 1 ran polish")
    const headA = lib.session(storyA).log.nodes.get(lib.session(storyA).log.head!)!
    assert.ok(
      run1Theater,
      `Run 1 ran theater; seen=${JSON.stringify(seen.map((s) => ({ model: s.model, stage: s.stage })))}; stages=${JSON.stringify(headA.stages)}; plan=${JSON.stringify(headA.frozenPlan)}`,
    )
    assert.equal(run1Polish.model, "m-v1", "in-flight polish keeps frozen V1 model")
    assert.ok(run1Polish.text.includes("HAT_POLISH_V1"), "in-flight polish keeps frozen V1 hat")
    assert.ok(!run1Polish.text.includes("HAT_POLISH_V2"))
    assert.equal(run1Theater.model, "m-v1", "in-flight theater keeps frozen V1 model")
    assert.ok(run1Theater.text.includes("PACK_OPT_V1"), "in-flight theater keeps frozen V1 pack prompt")
    assert.ok(!run1Theater.text.includes("PACK_OPT_V2"))

    // Next independent turns on BOTH Story A and Story B immediately adopt V2 pack, V2 hats, and V2 models!
    seen.length = 0
    await collect(lib.submit(storyA, { kind: "advance", input: { text: "Turn 2 A" } }))
    await collect(lib.submit(storyB, { kind: "advance", input: { text: "Turn 1 B" } }))

    const narrates = seen.filter((s) => s.stage === "narrate")
    const theaters = seen.filter((s) => s.stage === "theater")
    assert.equal(narrates.length, 2)
    assert.equal(theaters.length, 2)
    for (const n of narrates) {
      assert.equal(n.model, "m-v2")
      assert.ok(n.text.includes("PACK_BODY_V2"))
      assert.ok(n.text.includes("HAT_NARRATE_V2"))
    }
    for (const t of theaters) {
      assert.equal(t.model, "m-v2")
      assert.ok(t.text.includes("PACK_OPT_V2"))
    }
  } finally {
    releasePolish.resolve()
    await Effect.runPromise(lib.close)
    void stub.stop(true)
    data.close()
  }
})

test("3. adding a new auto theater to a shared pack does NOT auto-invoke on existing stories, while new stories adopt it", async () => {
  const data = open(":memory:")
  const theaterCalls: string[] = []
  const model = fake((call): FakeReply => {
    const doc = readStage(call)
    if (doc.schemas) theaterCalls.push(...Object.keys(doc.schemas))
    return defaultAnswer(doc, canned)
  })
  const lib = library({ data, model: () => model })
  try {
    const card = {
      ...chat,
      id: CardId.make("growth-card"),
      pipeline: { lookup: false, polish: false, record: false, offstage: false, dream: false },
    }
    lib.cards.install(card, { via: "file" })
    lib.packs.put({ ...makeSharedPack(), default: true })

    // Existing story created BEFORE `director_note` exists on the shared pack
    const existingStory = lib.stories.create(card.id)

    // Master shared pack adds a brand new auto theater `director_note`
    lib.packs.put({
      ...makeSharedPack(),
      theaters: [
        ...(makeSharedPack().theaters ?? []),
        {
          id: ProductId.make("director_note"),
          on: true,
          trigger: "turn",
          text: "Short stage direction",
          schema: { type: "string" },
        },
      ],
    })

    // Existing story's resolved mode for the new theater is "manual", NOT "auto"
    const existingDirector = lib.storyView(existingStory).layer.theaters.find((t) => t.id === "director_note")
    assert.equal(existingDirector?.mode, "manual")

    theaterCalls.length = 0
    await collect(lib.submit(existingStory, { kind: "advance", input: { text: "Continue existing" } }))
    assert.ok(theaterCalls.includes("options"))
    assert.ok(!theaterCalls.includes("director_note"), "existing story must not silently gain auto LLM calls")

    // Existing story CAN still explicitly demand the newly added theater
    const existingHead = lib.session(existingStory).log.head!
    theaterCalls.length = 0
    const demanded = await collect(
      lib.submit(existingStory, {
        kind: "runStage",
        node: existingHead,
        stage: "theater",
        product: ProductId.make("director_note"),
      }),
    )
    assert.ok(demanded.every((e) => e.kind !== "error"))
    assert.ok(theaterCalls.includes("director_note"))

    // Newly created story DOES adopt `director_note` as "auto"
    const freshStory = lib.stories.create(card.id)
    assert.equal(lib.storyView(freshStory).layer.theaters.find((t) => t.id === "director_note")?.mode, "auto")
    theaterCalls.length = 0
    await collect(lib.submit(freshStory, { kind: "advance", input: { text: "Start fresh" } }))
    assert.ok(theaterCalls.includes("director_note"), "newly created story adopts new auto theater")
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("4. turning a theater off in Story A leaves card checkpoint clean, leaves Story B untouched, and rejects direct demand (tavern.demand path)", async () => {
  const data = open(":memory:")
  const theaterCalls: string[] = []
  const model = fake((call): FakeReply => {
    const doc = readStage(call)
    if (doc.schemas) theaterCalls.push(...Object.keys(doc.schemas))
    return defaultAnswer(doc, canned)
  })
  const lib = library({ data, model: () => model })
  try {
    const card = {
      ...cardWithInner(),
      pipeline: { lookup: false, polish: false, record: false, offstage: false, dream: false },
    }
    lib.cards.install(card, { via: "file" })
    assert.equal(lib.checkpoints.get("card", card.id).standing.status, "clean")

    const storyA = lib.stories.create(card.id, { pack: null })
    const storyB = lib.stories.create(card.id, { pack: null })

    // Turn `inner` OFF in Story A alone
    lib.stories.patch(storyA, { products: { [productChoiceKey("card", "inner")]: "off" } })

    // Card asset and its checkpoint stay completely clean (never drifted!)
    assert.equal(lib.checkpoints.get("card", card.id).standing.status, "clean")
    assert.equal(lib.cards.whole(card.id).card.theaters?.[0]?.on, true)
    // Story B still has `inner` as "auto"
    assert.equal(lib.storyView(storyB).layer.theaters.find((t) => t.id === "inner")?.mode, "auto")

    // Story A turn does not invoke `inner`; Story B turn DOES invoke `inner`
    theaterCalls.length = 0
    await collect(lib.submit(storyA, { kind: "advance", input: { text: "Story A" } }))
    assert.deepEqual(theaterCalls, [])

    theaterCalls.length = 0
    await collect(lib.submit(storyB, { kind: "advance", input: { text: "Story B" } }))
    assert.deepEqual(theaterCalls, ["inner"])

    // Whole-stage theater rerun on Story A skips the "off" theater cleanly (refuses with "no theater to run again" & 0 LLM calls)
    const nodeA = lib.session(storyA).log.head!
    theaterCalls.length = 0
    const rerun = await collect(lib.submit(storyA, { kind: "runStage", node: nodeA, stage: "theater" }))
    assert.deepEqual(theaterCalls, [])
    const rerunErr = rerun.find((e) => e.kind === "error")
    assert.ok(rerunErr && rerunErr.kind === "error")
    assert.equal(rerunErr.code, "rejected")
    assert.match(rerunErr.message, /no theater to run again/)

    // Demanding `inner` individually (same path as `tavern.demand()`) is refused with Rejected
    const demand = await collect(
      lib.submit(storyA, { kind: "runStage", node: nodeA, stage: "theater", product: ProductId.make("inner") }),
    )
    const err = demand.find((e) => e.kind === "error")
    assert.ok(err && err.kind === "error")
    assert.equal(err.code, "rejected")
    assert.match(err.message, /disabled in this story/)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("5. deleting a selected palette entry from the master Writing Pack emits an explicit diagnostic instead of silently switching POV", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const card = { ...chat, id: CardId.make("palette-card") }
    lib.cards.install(card, { via: "file" })
    lib.packs.put({ ...makeSharedPack(), default: true })
    const story = lib.stories.create(card.id, {
      pack: PackId.make("writing"),
      palette: { perspective: "pov.first" },
    })

    // Author deletes `pov.first` from the shared Writing Pack and marks `pov.third` as enabled default
    const editedPack: Layer = {
      ...makeSharedPack(),
      entries: [
        { id: "pov.third", tag: "perspective", activation: "always", text: "POV_THIRD_MARKER", enabled: true },
        { id: "shared.tone", activation: "always", text: "PACK_BODY_V1", enabled: true },
      ],
    }
    lib.packs.put(editedPack)

    // 1. Direct runtime resolution emits dropped + omitted invalid diagnostic, with NO silent fallback to pov.third
    const { resolved, omitted } = resolveWithTrace(card, {
      pack: editedPack,
      palette: { perspective: "pov.first" },
    })
    assert.equal(
      resolved.entries.some((e) => e.text.includes("POV_THIRD_MARKER")),
      false,
      "must NOT silently fall back to pov.third",
    )
    assert.ok(resolved.dropped.some((d) => d.kind === "entry" && d.id === "pov.first" && d.why.includes("pov.first")))
    assert.ok(omitted.some((o) => o.category === "entry" && o.reason === "invalid" && o.detail?.includes("pov.first")))

    // 2. Preview surface exposes the diagnostic clearly and omits POV_THIRD_MARKER
    const prev = lib.preview({ facet: "story", storyId: story })
    assert.ok(!JSON.stringify(prev.messages).includes("POV_THIRD_MARKER"))
    assert.ok(
      prev.diagnostics.some((d) => d.code === "layer_dropped" && d.message.includes("pov.first")),
      `expected layer_dropped diagnostic mentioning pov.first, got ${JSON.stringify(prev.diagnostics)}`,
    )
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("6. revoking an external MCP tool grant mid-run immediately blocks subsequent tool calls in the same Run", async () => {
  const data = open(":memory:")
  const serverId = ExternalMcpId.make("live-lab")
  let step1Called = 0
  let step2Called = 0
  let revokeNow = () => {}

  using remote = mcpDouble({
    tools: [
      {
        name: "step1",
        call: () => {
          step1Called++
          // Revoke grant mid-run, AFTER RunSnapshot has been frozen!
          revokeNow()
          return { content: [{ type: "text", text: "step1-ok" }] }
        },
      },
      {
        name: "step2",
        call: () => {
          step2Called++
          return { content: [{ type: "text", text: "step2-should-never-run" }] }
        },
      },
    ],
  })

  let lookupRound = 0
  const model = fake((call: FakeCall): FakeReply => {
    const doc = readStage(call)
    if (doc.phase === "lookup") {
      lookupRound++
      if (lookupRound === 1) return toolCall(`mcp__${serverId}__step1`, {}, "t1")
      if (lookupRound === 2) return toolCall(`mcp__${serverId}__step2`, {}, "t2")
      return toolCall("commit", { deliver: [] }, "t3")
    }
    return defaultAnswer(doc, canned)
  })

  const lib = library({ data, model: () => model })
  try {
    await lib.externalMcp.put(serverId, { url: remote.url, name: "Live Lab" })
    lib.agents.set("builtin:worldkeeper", {
      externalMcp: [{ serverId, tools: ["step1", "step2"] }],
    })
    revokeNow = () => {
      lib.agents.set("builtin:worldkeeper", { externalMcp: [] })
    }

    const card = {
      ...chat,
      id: CardId.make("mcp-revoke-card"),
      lore: [],
      pipeline: {
        lookup: true,
        narrate: true,
        polish: false,
        theater: false,
        record: false,
        offstage: false,
        dream: false,
      },
    }
    lib.cards.install(card, { via: "file" })
    const story = lib.stories.create(card.id)
    const events = await collect(lib.submit(story, { kind: "advance", input: { text: "Check tools" } }))
    assert.ok(events.every((e) => e.kind !== "error"))
    assert.equal(step1Called, 1, "first tool ran while grant was active")
    assert.equal(step2Called, 0, "second tool MUST be blocked immediately after mid-run grant revocation")
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("7. judge-equipped pack & card theaters work cleanly in manual/off modes and when added to a shared pack on an existing story (P0-1)", async () => {
  const data = open(":memory:")
  const theaterCalls: string[] = []
  let judgeCalls = 0
  const decisionStub = Bun.serve({
    port: 0,
    fetch() {
      judgeCalls++
      return Response.json({
        id: "dec-1",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "YES" },
            finish_reason: "stop",
            logprobs: {
              content: [
                {
                  token: "YES",
                  logprob: -0.05,
                  top_logprobs: [
                    { token: "YES", logprob: -0.05 },
                    { token: "NO", logprob: -3.0 },
                  ],
                },
              ],
            },
          },
        ],
      })
    },
  })
  const model = fake((call): FakeReply => {
    const doc = readStage(call)
    if (doc.schemas) theaterCalls.push(...Object.keys(doc.schemas))
    return defaultAnswer(doc, { ...canned, judge_aside: "Pack aside text", card_judge: "Card aside text" })
  })
  const lib = library({ data, model: () => model })
  try {
    data.secrets.put({ id: SecretId.make("dk"), name: "dk", type: "api_key", value: "sk-dec" })
    const decId = ProviderId.make("dec-stub")
    const decModel = ModelId.make("fake-decision")
    lib.decision.put({
      id: decId,
      name: "Stub Decisions",
      enabled: true,
      format: "openai",
      url: `http://127.0.0.1:${decisionStub.port}/v1`,
      models: [decModel],
      secret: SecretId.make("dk"),
    })
    lib.decision.setActive({ provider: decId, model: decModel })
    const card = {
      ...chat,
      id: CardId.make("judge-manual-card"),
      pipeline: { lookup: false, polish: false, record: false, offstage: false, dream: false },
      theaters: [
        {
          id: ProductId.make("card_judge"),
          on: true,
          trigger: "turn" as const,
          judge: "Should the card aside run?",
          text: "Write a card aside.",
          schema: { type: "string" },
        },
      ],
    }
    lib.cards.install(card, { via: "file" })
    lib.packs.put({ ...makeSharedPack(), default: true })

    // Existing story created before pack gains a judge-equipped auto theater
    const existingStory = lib.stories.create(card.id)
    // Add judge-equipped auto theater to shared pack
    lib.packs.put({
      ...makeSharedPack(),
      theaters: [
        ...(makeSharedPack().theaters ?? []),
        {
          id: ProductId.make("judge_aside"),
          on: true,
          trigger: "turn",
          judge: "Is there an unspoken tension?",
          text: "Write a pack aside.",
          schema: { type: "string" },
        },
      ],
    })

    // Existing story downgrades newly added judge-equipped auto pack theater to "manual" without throwing
    const existingView = lib.storyView(existingStory)
    assert.equal(existingView.layer.theaters.find((t) => t.id === "judge_aside")?.mode, "manual")
    const existingPrev = lib.preview({ facet: "story", storyId: existingStory })
    assert.ok(existingPrev.messages.length > 0)

    // Existing story turn does NOT auto-run `judge_aside`, DOES run `card_judge`
    theaterCalls.length = 0
    judgeCalls = 0
    await collect(lib.submit(existingStory, { kind: "advance", input: { text: "First turn" } }))
    assert.ok(theaterCalls.includes("card_judge"))
    assert.ok(!theaterCalls.includes("judge_aside"))

    // Demanding `judge_aside` manually runs without invoking judge and returns output
    const existingHead = lib.session(existingStory).log.head!
    theaterCalls.length = 0
    judgeCalls = 0
    const demanded = await collect(
      lib.submit(existingStory, {
        kind: "runStage",
        node: existingHead,
        stage: "theater",
        product: ProductId.make("judge_aside"),
      }),
    )
    assert.ok(demanded.every((e) => e.kind !== "error"))
    assert.deepEqual(theaterCalls, ["judge_aside"])
    assert.equal(judgeCalls, 0, "manual demand must bypass judge")

    // Fresh story starts with `judge_aside` as "auto", then player switches pack theater to "manual" and card theater to "off"
    const freshStory = lib.stories.create(card.id)
    assert.equal(lib.storyView(freshStory).layer.theaters.find((t) => t.id === "judge_aside")?.mode, "auto")
    lib.stories.patch(freshStory, {
      products: {
        [productChoiceKey("writing", "judge_aside")]: "manual",
        [productChoiceKey("card", "card_judge")]: "off",
      },
    })
    await withServer(lib, async (base) => {
      const cardRes = await fetch(`${base}/card`, { headers: { "x-tavern-story": String(freshStory) } })
      assert.equal(cardRes.status, 200)
      const prevRes = await fetch(`${base}/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ facet: "story", storyId: freshStory }),
      })
      assert.equal(prevRes.status, 200)
    })
    theaterCalls.length = 0
    judgeCalls = 0
    await collect(lib.submit(freshStory, { kind: "advance", input: { text: "Second story turn" } }))
    assert.ok(!theaterCalls.includes("judge_aside"))
    assert.ok(!theaterCalls.includes("card_judge"))
    assert.equal(judgeCalls, 0)

    const freshHead = lib.session(freshStory).log.head!
    theaterCalls.length = 0
    const freshDemand = await collect(
      lib.submit(freshStory, {
        kind: "runStage",
        node: freshHead,
        stage: "theater",
        product: ProductId.make("judge_aside"),
      }),
    )
    assert.ok(freshDemand.every((e) => e.kind !== "error"))
    assert.deepEqual(theaterCalls, ["judge_aside"])
    assert.equal(judgeCalls, 0)
  } finally {
    await Effect.runPromise(lib.close)
    void decisionStub.stop(true)
    data.close()
  }
})

test("8. Catalog config.apply removing a provider model unbinds story.choices.narrator.model (P0-2)", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  try {
    data.providers.put({
      id: ProviderId.make("prov"),
      name: "Prov",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://example.com/v1" } },
      models: [{ id: ModelId.make("keep") }, { id: ModelId.make("drop") }],
    })
    const card = { ...chat, id: CardId.make("catalog-unbind-card") }
    lib.cards.install(card, { via: "file" })
    const story = lib.stories.create(card.id, {
      narrator: { model: { provider: ProviderId.make("prov"), model: ModelId.make("drop") }, hat: null },
    })
    assert.equal(lib.storyView(story).choices.narrator?.model?.model, "drop")

    await withServer(lib, async (base) => {
      const readRes = await fetch(`${base}/capabilities/config.read`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: ["prov"] }),
      })
      assert.equal(readRes.status, 200, await readRes.clone().text())
      const readBody = (await readRes.json()) as { targets: { revision: string; value: { models: unknown[] } }[] }
      const applyRes = await fetch(`${base}/capabilities/config.apply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          target: { kind: "provider", id: "prov" },
          revision: readBody.targets[0].revision,
          changes: [{ path: "/models", from: readBody.targets[0].value.models, to: [{ id: "keep" }] }],
          summary: "remove drop model",
        }),
      })
      assert.equal(applyRes.status, 200, await applyRes.clone().text())
    })

    // story.choices.narrator.model was unbound while hat: null remained intact
    assert.equal(lib.storyView(story).choices.narrator?.model, undefined)
    assert.equal(lib.storyView(story).choices.narrator?.hat, null)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("9. deleting a writing pack strips its product overrides from story.choices.products while preserving card product overrides (P1-2)", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const card = cardWithInner()
    lib.cards.install(card, { via: "file" })
    lib.packs.put({ ...makeSharedPack(), default: true })
    const story = lib.stories.create(card.id, {
      pack: PackId.make("writing"),
      palette: { perspective: "pov.third" },
      products: {
        [productChoiceKey("card", "inner")]: "manual",
        [productChoiceKey("writing", "options")]: "off",
      },
    })
    lib.packs.del(PackId.make("writing"))
    const after = lib.storyView(story).choices
    assert.equal(after.pack, null)
    assert.deepEqual(after.palette, {})
    assert.deepEqual(after.products, { [productChoiceKey("card", "inner")]: "manual" })

    // Reinstalling a pack with the same slug does NOT resurrect old product overrides
    lib.packs.put(makeSharedPack())
    lib.stories.patch(story, { pack: PackId.make("writing") })
    assert.equal(lib.storyView(story).choices.products[productChoiceKey("writing", "options")], "auto")
    assert.equal(lib.storyView(story).choices.products[productChoiceKey("card", "inner")], "manual")
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})
