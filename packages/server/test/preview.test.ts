import { test } from "vite-plus/test"
import { HatId, ModelId, PersonaId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import assert from "node:assert/strict"
import { fake, fakeText } from "@effect-tavern/provider"
import { readCard } from "@effect-tavern/runtime/support/author.ts"
import { bunPreparePure } from "@effect-tavern/runtime/support/sandbox.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import type { PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import type { TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import type { Event as RuntimeEvent } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { shelf } from "../src/shelf.ts"
import { parseSse, withServer } from "./helpers.ts"

const lifeOfPi = await readCard(new URL("../../../samples/life-of-pi/life-of-pi.yaml", import.meta.url))
const canned = { notes: "N1", options: ["A", "B", "C", "D"], people: [], scene: { place: "P", present: [] } }

const sse = (text: string) => parseSse<TimelineEvent | Extract<RuntimeEvent, { kind: "call" }>>(text)

const as = <F extends PreviewNarrateResult["facet"]>(facet: F, res: PreviewNarrateResult) => {
  assert.equal(res.facet, facet)
  return res as Extract<PreviewNarrateResult, { facet: F }>
}

/** The bond a cut read, as the condition that left a fragment out of it saw it. */
const bondOf = (res: PreviewNarrateResult) =>
  res.omitted.flatMap((o) => o.source.whenDetails ?? []).find((d) => d.path === "bond")?.actual

const post = (base: string, path: string, body: unknown, headers?: Record<string, string>, method = "POST") =>
  fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  })

test("POST /preview card/hat facets, unsaved candidates, routing/connection meta, and 400/404 mappings", async () => {
  const data = open(":memory:")
  shelf(data, { preparePure: bunPreparePure }).install(lifeOfPi, { via: "file" })
  const lib = library({ data, preparePure: bunPreparePure })
  await withServer(lib, async (base) => {
    const postPreview = (body: unknown, headers?: Record<string, string>) => post(base, "/preview", body, headers)
    // Card facet ignores stale x-tavern-story and creates zero stories; a card not on the shelf is a 404
    const r2 = await postPreview(
      { facet: "card", cardId: lifeOfPi.id, greetingIndex: 0 },
      { "x-tavern-story": "99999" },
    )
    assert.equal(r2.status, 200)
    const p2 = as("card", (await r2.json()) as PreviewNarrateResult)
    assert.equal(p2.connection.routingSource, "none")
    assert.equal(p2.connection.format, undefined)
    assert.equal(lib.stories.list().length, 0)

    const noGreeting = as(
      "card",
      (await (
        await postPreview({ facet: "card", cardId: lifeOfPi.id, greetingIndex: null })
      ).json()) as PreviewNarrateResult,
    )
    assert.equal(noGreeting.opening.greetingIndex, null)
    assert.equal(noGreeting.card.id, lifeOfPi.id)

    assert.equal((await postPreview({ facet: "card", cardId: "_free-chat" })).status, 404)
    // a world other than an opening's is a scene (preview-scene.test.ts)
    for (const extra of [{ fields: { "/裂隙": 2 } }, { events: ["试探"] }])
      assert.equal((await postPreview({ facet: "card", cardId: lifeOfPi.id, ...extra })).status, 400)

    // Unsaved candidateCard reflects edits while GET /cards/:id and GET /cards/:id/whole stay untouched
    const beforeView = await (await fetch(`${base}/cards/${lifeOfPi.id}`)).json()
    const beforeWhole = (await (await fetch(`${base}/cards/${lifeOfPi.id}/whole`)).json()) as {
      card: typeof lifeOfPi
      rev: string
    }
    const candidateCard = {
      ...beforeWhole.card,
      lore: [...beforeWhole.card.lore, { activation: "always", id: "style", text: "UNSAVED-FRAME-MARKER" }],
    }
    const candRes = await postPreview({ facet: "card", cardId: lifeOfPi.id, candidateCard })
    assert.equal(candRes.status, 200)
    assert.ok(
      JSON.stringify(((await candRes.json()) as PreviewNarrateResult).messages).includes("UNSAVED-FRAME-MARKER"),
    )
    assert.deepEqual(await (await fetch(`${base}/cards/${lifeOfPi.id}`)).json(), beforeView)
    assert.deepEqual(await (await fetch(`${base}/cards/${lifeOfPi.id}/whole`)).json(), beforeWhole)

    // Routed disabled provider with no secret + unsaved candidateHat -> HTTP 200 + wireError + connection_unavailable
    lib.providers.put({
      id: ProviderId.make("anthropic-nosecret"),
      name: "Anthropic Preview",
      enabled: false,
      defaultFormat: "anthropic",
      endpoints: { anthropic: { url: "https://api.anthropic.com" } },
      cache: "1h",
      models: [{ id: ModelId.make("claude-test") }],
    })
    const model = { provider: ProviderId.make("anthropic-nosecret"), model: ModelId.make("claude-test") }
    lib.agents.set("builtin:narrator", { works: { narrate: { model } } })

    const hatRes = await postPreview({
      facet: "card",
      cardId: lifeOfPi.id,
      candidateHat: {
        id: "unsaved-hat",
        name: "Unsaved Prefill Hat",
        narrate: { tail: [{ role: "assistant", text: "Story continues:" }] },
      },
      input: { text: "早安小派" },
    })
    assert.equal(hatRes.status, 200)
    const hatBody = (await hatRes.json()) as PreviewNarrateResult
    assert.equal(hatBody.connection.format, "anthropic")
    assert.equal(hatBody.connection.routingSource, "default")
    assert.equal(hatBody.connection.hatId, "unsaved-hat")
    assert.equal(hatBody.wireError?.code, "prefill_disallowed")
    assert.equal(lib.hats.list().length, 0)

    // Saved hat, default route, persona/pack attribution, hatId: null override, and hat facet isolation
    lib.hats.put({
      id: HatId.make("saved-hat"),
      name: "Saved Hat",
      narrate: { tail: [{ role: "user", text: "SAVED-HAT-TAIL" }] },
    })
    lib.agents.set("builtin:narrator", { works: { narrate: { model, hat: HatId.make("saved-hat") } } })
    lib.personas.put({ id: PersonaId.make("p-default"), name: "默认角色", text: "你是默认角色。" })
    lib.personas.put({ id: PersonaId.make("p-hero"), name: "林远", text: "你是林远。", default: false })
    lib.packs.put({
      id: "tone-pack",
      name: "文风包",
      default: true,
      entries: [{ activation: "always", id: "pack-note", text: "PACK-FRAGMENT-TEXT" }],
    })
    assert.throws(() => lib.locals.write(lifeOfPi.id, { persona: "p-hero" }))

    const withSavedHat = (await (
      await postPreview({
        facet: "card",
        cardId: lifeOfPi.id,
        choices: { persona: { kind: "persona", id: PersonaId.make("p-hero") } },
      })
    ).json()) as PreviewNarrateResult
    assert.equal(withSavedHat.connection.routingSource, "default")
    assert.equal(withSavedHat.connection.hatId, "saved-hat")
    assert.ok(withSavedHat.diagnostics.some((d) => d.code === "connection_unavailable"))
    assert.ok(withSavedHat.traces.flatMap((t) => t.spans).some((s) => s.source.personaId === "p-hero"))
    assert.ok(withSavedHat.traces.flatMap((t) => t.spans).some((s) => s.source.packName === "文风包"))

    const hatOnly = as("hat", (await (await postPreview({ facet: "hat" })).json()) as PreviewNarrateResult)
    assert.equal("card" in hatOnly, false)
    assert.equal(hatOnly.connection.hatId, "saved-hat")
    assert.equal(JSON.stringify(hatOnly.messages).includes("PACK-FRAGMENT-TEXT"), false)
    assert.equal(JSON.stringify(hatOnly.messages).includes("林远"), false)

    const forcedNoHat = (await (
      await postPreview({ facet: "card", cardId: lifeOfPi.id, hatId: null })
    ).json()) as PreviewNarrateResult
    assert.equal(forcedNoHat.connection.hatId, undefined)
    assert.equal(JSON.stringify(forcedNoHat.messages).includes("SAVED-HAT-TAIL"), false)

    // Stale model route still returns 200 with connection_unavailable diagnostic
    data.agents.write("builtin:narrator", {
      works: { narrate: { model: { ...model, model: ModelId.make("removed") } } },
    })
    const stale = (await (await postPreview({ facet: "card", cardId: lifeOfPi.id })).json()) as PreviewNarrateResult
    assert.ok(stale.diagnostics.some((d) => d.code === "connection_unavailable" && d.message.includes("removed")))

    // Clean 400 and 404 HTTP mappings
    assert.equal((await postPreview("{")).status, 400)
    assert.equal((await postPreview({})).status, 400)
    assert.equal((await postPreview({ facet: "story" })).status, 400)
    assert.equal((await postPreview({ facet: "card" })).status, 400)
    assert.equal((await postPreview({ facet: "invalid" })).status, 400)
    const badCardRes = await postPreview({ facet: "card", candidateCard: { id: "bad" } })
    assert.equal(badCardRes.status, 400)
    assert.equal(((await badCardRes.json()) as { code?: string }).code, "invalid-candidate")
    const badHatRes = await postPreview({ facet: "hat", candidateHat: { id: "bad", name: 123 } })
    assert.equal(badHatRes.status, 400)
    assert.equal(((await badHatRes.json()) as { code?: string }).code, "invalid-candidate")
    assert.equal((await postPreview({ facet: "card", cardId: "nonexistent-card" })).status, 404)
    assert.equal((await postPreview({ facet: "story", storyId: 99999 })).status, 404)
    assert.equal((await postPreview({ facet: "card", cardId: lifeOfPi.id, hatId: "nonexistent-hat" })).status, 404)
    assert.equal((await fetch(`${base}/preview`)).status, 404)
  })
})

test("Story facet branches independently and reflects PUT /hats edits without mutating historical traces", async () => {
  const data = open(":memory:")
  shelf(data).install({ ...chat, greetings: [{ text: "Opening line" }] }, { via: "file" })
  let narrateSeq = 0
  const scripted = fake((o) => {
    const doc = readStage(o)
    if (doc.phase === "narrate") {
      const txt = o.prompt.map(fakeText).join("\n")
      narrateSeq++
      return {
        text: txt.includes("Branch A")
          ? `Reply A #${narrateSeq}`
          : txt.includes("Branch B")
            ? `Reply B #${narrateSeq}`
            : `Reply Base #${narrateSeq}`,
      }
    }
    return defaultAnswer(doc, canned)
  })
  const lib = library({ data, model: () => scripted })
  lib.hats.put({
    id: HatId.make("story-hat"),
    name: "Story Hat",
    narrate: { tail: [{ role: "user", text: "HAT-V1" }] },
  })
  lib.agents.set("builtin:narrator", { works: { narrate: { hat: HatId.make("story-hat") } } })
  const storyId = lib.stories.create(chat.id)
  await withServer(lib, async (base) => {
    const act = async (body: unknown) => {
      const res = await post(base, "/", body, { "x-tavern-story": String(storyId) })
      assert.equal(res.status, 200)
      return (
        sse(await res.text()).findLast((e) => e.event === "change")!.data as Extract<TimelineEvent, { kind: "change" }>
      ).node!
    }
    const rootNode = await act({ kind: "greet" })
    const branchA = await act({ kind: "advance", parent: rootNode.id, input: { text: "Branch A move" } })
    await act({ kind: "setField", node: branchA.id, patches: [{ op: "replace", path: "/bond", value: 3 }] })
    const branchB = await act({ kind: "advance", parent: rootNode.id, input: { text: "Branch B move" } })
    await act({ kind: "setField", node: branchB.id, patches: [{ op: "replace", path: "/bond", value: 9 }] })
    const branchASwipe = await act({ kind: "swipe", node: branchA.id })
    await act({ kind: "setField", node: branchASwipe.id, patches: [{ op: "replace", path: "/bond", value: 2 }] })

    const prevA = as(
      "story",
      (await (
        await post(base, "/preview", { facet: "story", storyId, nodeId: branchA.id })
      ).json()) as PreviewNarrateResult,
    )
    const prevASwipe = as(
      "story",
      (await (
        await post(base, "/preview", { facet: "story", storyId, nodeId: branchASwipe.id })
      ).json()) as PreviewNarrateResult,
    )
    const prevB = as(
      "story",
      (await (
        await post(base, "/preview", { facet: "story", storyId, nodeId: branchB.id })
      ).json()) as PreviewNarrateResult,
    )

    assert.equal(bondOf(prevA), 3)
    assert.ok(JSON.stringify(prevA.messages).includes("Reply A #1"))
    assert.ok(!JSON.stringify(prevA.messages).includes("Branch B move"))
    assert.equal(bondOf(prevASwipe), 2)
    assert.ok(JSON.stringify(prevASwipe.messages).includes("Reply A #3"))
    assert.equal(bondOf(prevB), 9)
    assert.ok(JSON.stringify(prevB.messages).includes("Reply B #2"))

    const prevRoot = as(
      "story",
      (await (await post(base, "/preview", { facet: "story", storyId, nodeId: null })).json()) as PreviewNarrateResult,
    )
    assert.equal(prevRoot.story.nodeId, null)
    assert.equal(prevRoot.story.turnCount, 0)
    assert.equal((await post(base, "/preview", { facet: "story", storyId, nodeId: 99999 })).status, 404)

    // Edit saved Hat via HTTP -> historical trace preserved, preview updates immediately
    const traceBefore = JSON.stringify(lib.trace(storyId, branchA.id))
    assert.ok(traceBefore.includes("HAT-V1"))
    assert.equal(
      (
        await post(
          base,
          "/hats/story-hat",
          { name: "Story Hat", narrate: { tail: [{ role: "user", text: "HAT-V2-UPDATED" }] } },
          undefined,
          "PUT",
        )
      ).status,
      200,
    )
    assert.equal(JSON.stringify(lib.trace(storyId, branchA.id)), traceBefore)
    const updated = (await (
      await post(base, "/preview", { facet: "story", storyId, nodeId: branchA.id })
    ).json()) as PreviewNarrateResult
    assert.ok(JSON.stringify(updated.messages).includes("HAT-V2-UPDATED"))
    assert.ok(!JSON.stringify(updated.messages).includes("HAT-V1"))
  })
})

test("Env/pinned fallback and /hats PUT validation/normalization seam with /preview", async () => {
  const data = open(":memory:")
  shelf(data, { preparePure: bunPreparePure }).install(lifeOfPi, { via: "file" })
  let llmCalls = 0
  const pinnedLib = library({
    data,
    preparePure: bunPreparePure,
    pinned: true,
    model: () => ({
      ...fake(() => {
        llmCalls++
        throw new Error("preview must never call any LLM")
      }),
      format: "gemini",
      prefill: false,
      reasoningBack: false,
    }),
  })
  const envLib = library({ data })
  data.agents.write("builtin:narrator", {
    works: { narrate: { model: { provider: ProviderId.make("missing"), model: ModelId.make("missing") } } },
  })
  const stale = envLib.preview({ facet: "hat" })
  assert.equal(stale.connection.routingSource, "none")
  assert.ok(
    stale.diagnostics.some((d) => d.code === "connection_unavailable" && d.message.includes("no provider missing")),
  )

  await withServer(pinnedLib, async (pinnedBase) => {
    const res = await post(pinnedBase, "/preview", {
      facet: "card",
      cardId: lifeOfPi.id,
      greetingIndex: 0,
      candidateHat: {
        id: "env-hat",
        name: "Env Prefill Hat",
        narrate: { tail: [{ role: "assistant", text: "Tail prefill" }] },
      },
    })
    assert.equal(res.status, 200)
    const body = (await res.json()) as PreviewNarrateResult
    assert.equal(body.connection.routingSource, "env")
    assert.equal(body.connection.format, "gemini")
    assert.equal(body.wireError?.code, "prefill_disallowed")
    assert.equal(llmCalls, 0)
  })

  // Routed capabilities.tools = false + /hats PUT normalization & bad delivery tool refusal
  const lib = library({ data, preparePure: bunPreparePure })
  lib.providers.put({
    id: ProviderId.make("no-tools"),
    name: "No Tools Gateway",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "https://example.com/v1" } },
    models: [{ id: ModelId.make("plain-chat"), capabilities: { tools: false, prefill: true } }],
  })
  lib.agents.set("builtin:narrator", {
    works: { narrate: { model: { provider: ProviderId.make("no-tools"), model: ModelId.make("plain-chat") } } },
  })
  await withServer(lib, async (base) => {
    const wrapHat = {
      name: "Wrap Hat",
      deliver: "tool" as const,
      toolChoice: "force" as const,
      wrap: true,
      tool: { name: "actual_content", description: "Story: {{context}}", param: "   " },
    }
    assert.equal((await post(base, "/hats/h-wrap", wrapHat, undefined, "PUT")).status, 200)
    const stored = lib.hats.list().find((h) => h.id === "h-wrap")
    assert.deepEqual(stored?.tool, { name: "actual_content", description: "Story: {{context}}" })
    assert.equal(stored?.wrap, true)

    assert.equal(
      (await post(base, "/hats/h-text", { name: "Text Wrap", wrap: true, tool: { name: "x" } }, undefined, "PUT"))
        .status,
      200,
    )
    assert.deepEqual(
      lib.hats.list().find((h) => h.id === "h-text"),
      { id: "h-text", name: "Text Wrap" },
    )

    const badName = await post(base, "/hats/h-bad", { ...wrapHat, tool: { name: "my tool!" } }, undefined, "PUT")
    assert.equal(badName.status, 400)
    assert.match(await badName.text(), /the delivery tool name \\?"my tool!\\?" is not one every model accepts/)
    assert.equal(
      lib.hats.list().some((h) => h.id === "h-bad"),
      false,
    )

    const prev = (await (
      await post(base, "/preview", { facet: "card", cardId: lifeOfPi.id, greetingIndex: 0, hatId: "h-wrap" })
    ).json()) as PreviewNarrateResult
    assert.equal(prev.connection.tools, false)
    assert.equal(prev.connection.wrap, true)
    assert.ok(prev.diagnostics.some((d) => d.code === "deliver_needs_tools" && d.level === "error"))

    const candBad = await post(base, "/preview", {
      facet: "card",
      cardId: lifeOfPi.id,
      candidateHat: { id: "unsaved-bad", ...wrapHat, tool: { name: "9lives" } },
    })
    assert.equal(candBad.status, 400)
    assert.match(await candBad.text(), /is not one every model accepts/)
  })
})

test("a narrator that looks things up on a model without tools is told so in the preview", async () => {
  for (const tools of [true, false]) {
    const data = open(":memory:")
    shelf(data).install(chat, { via: "file" })
    const lib = library({ data, model: () => ({ ...fake(() => ({ text: "" })), tools }) })
    await withServer(lib, async (base) => {
      lib.agents.set("builtin:narrator", { packs: { narrate: true } })
      const res = (await (
        await post(base, "/preview", { facet: "card", cardId: chat.id })
      ).json()) as PreviewNarrateResult
      assert.equal(res.connection.execution, "agent")
      assert.equal(
        res.diagnostics.some((d) => d.code === "agent_needs_tools" && d.level === "error"),
        !tools,
      )
      // a card that does not narrate asks nothing of its narrator
      const candidateCard = { ...chat, pipeline: { narrate: false } }
      const quiet = (await (
        await post(base, "/preview", { facet: "card", cardId: chat.id, candidateCard })
      ).json()) as PreviewNarrateResult
      assert.ok(!quiet.diagnostics.some((d) => d.code === "agent_needs_tools"))
    })
  }
})
