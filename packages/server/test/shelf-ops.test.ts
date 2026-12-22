// The shelf through the catalog on a real library: listed with what an agent chooses a card by, a card's world read
// by its id, a first request previewed as the routing's narrate model, hat and wire would send it (the Prompt Tree's
// own cut), and an edit drafted as changes at pointers into the card as read, opened and undone.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { CardId, HatId, ModelId, PackId, PersonaId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { prose } from "@effect-tavern/runtime/src/journal.ts"
import { readCard } from "@effect-tavern/runtime/support/author.ts"
import type { PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { dirSource } from "../src/read-source-dir.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { collect, withServer } from "./helpers.ts"

const lifeOfPi = await readCard(new URL("../../../samples/life-of-pi/life-of-pi.yaml", import.meta.url))
const light = {
  id: "light",
  title: "灯塔",
  fiction: [{ id: "keeper", text: "他替来船掌灯。" }],
  greetings: [],
  lore: [],
  guard: [],
  state: { schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, initial: { n: 0 } },
  logic: "export function act(s) { return { state: { n: s.n + 1 } } }",
}

const opened = async () => {
  const sandbox = await prepareBunSandbox()
  const lib = library({
    data: open(":memory:"),
    media: memoryMediaCas(),
    preparePure: sandbox.preparePure,
    runCodeModeEffect: sandbox.runCodeModeEffect,
  })
  lib.cards.install(lifeOfPi, { via: "file" })
  lib.cards.install(light, { via: "workshop" })
  return lib
}
/** What these calls answer, as far as the test reads it. */
interface Answer {
  readonly exports?: string[]
  readonly cards: readonly { id: string; title: string; bytes: number; world: string[]; exports?: string[] }[]
  readonly card: { lore: { id: string }[] }
  readonly message: string
  readonly state: unknown
  readonly narrator: unknown
  readonly pack: unknown
  readonly persona: unknown
  readonly size: { tokens: number; transcript: { tokens: number; ceiling: number | null } }
  readonly messages: unknown[]
  readonly tool: { description: string }
  readonly diagnostics: { code?: string; level?: string; rule?: string }[]
  readonly revision: string
  readonly ok: boolean
  readonly changes: { path: string }[]
  readonly draft: { id: string }
}
const caller = (base: string) => async (name: string, input: unknown) => {
  const r = await fetch(`${base}/capabilities/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  })
  return { status: r.status, body: (await r.json()) as Answer }
}

test("the shelf is listed by what an agent picks a card by, and a world is read off a card by its id", async () => {
  const lib = await opened()
  await withServer(lib, async (base) => {
    const call = caller(base)
    const listed = await call("cards.list", {})
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    const byId = Object.fromEntries(listed.body.cards.map((c) => [c.id, c]))
    assert.deepEqual(byId["light"], {
      id: "light",
      title: "灯塔",
      bytes: byId["light"].bytes,
      world: ["state", "logic"],
      exports: ["act"],
    })
    assert.equal(byId[lifeOfPi.id].title, lifeOfPi.title)
    assert.deepEqual(byId[lifeOfPi.id].exports, ["normalize", "derive"])
    assert.deepEqual((await call("cards.validate", { card: light })).body.exports, ["act"])
    assert.ok(byId[lifeOfPi.id].bytes > 10_000)

    const missing = await call("cards.read", { card: "ferry" })
    assert.equal(missing.status, 400)
    assert.match(missing.body.message, /no card ferry is on the shelf: cards\.list names the cards there/)

    const acted = await call("world.act", { card: "light", action: { type: "light" }, node: 0 })
    assert.equal(acted.status, 200, JSON.stringify(acted.body))
    assert.deepEqual(acted.body.state, { n: 1 })
    const again = await call("world.act", {
      card: "light",
      state: acted.body.state,
      action: { type: "light" },
      node: 0,
      actCount: 1,
    })
    assert.deepEqual(again.body.state, { n: 2 })
  })
})

test("prompt.preview compiles under the routing's narrate model, the hat it wears and that model's wire", async () => {
  const lib = await opened()
  lib.providers.put({
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: false,
    defaultFormat: "anthropic",
    endpoints: { anthropic: { url: "https://api.anthropic.com" } },
    models: [{ id: ModelId.make("claude-test") }],
  })
  lib.hats.put({ id: HatId.make("tool-hat"), name: "Tool hat", deliver: "tool", toolChoice: "force", wrap: true })
  lib.routing.write({
    stages: { narrate: { provider: "relay", model: "claude-test" } },
    stageHats: { narrate: "tool-hat" },
  })
  await withServer(lib, async (base) => {
    const call = caller(base)
    const preview = await call("prompt.preview", { card: lifeOfPi.id, input: "早安小派" })
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    assert.deepEqual(preview.body.narrator, {
      routing: "stage",
      provider: "relay",
      model: "claude-test",
      format: "anthropic",
      hat: { id: "tool-hat", name: "Tool hat" },
      deliver: "tool",
      toolChoice: "force",
    })
    // the hat wraps the scene into its delivery tool: the request is one line, the scene the tool's description
    assert.equal(preview.body.messages.length, 1)
    assert.match(preview.body.tool.description, /早安小派/)
    assert.ok(preview.body.diagnostics.some((d) => d.code === "connection_unavailable"))
    // the same cut the Prompt Tree draws
    const tree = (await (
      await fetch(`${base}/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ facet: "card", cardId: lifeOfPi.id, input: { text: "早安小派" } }),
      })
    ).json()) as PreviewNarrateResult
    assert.deepEqual(preview.body.messages, tree.wiredMessages ?? tree.messages)
    assert.equal(preview.body.tool.description, tree.connection.tool?.description)

    const opening = await call("prompt.preview", { card: lifeOfPi.id, opening: 99 })
    assert.equal(opening.status, 400)
    assert.match(opening.body.message, /opening/)
  })
})

test("prompt.preview says the pack and persona a new story of the card takes, and the request's size", async () => {
  // chat 74: four previews carried no pack, and nothing said why (the player had unstarred the starter pack)
  const lib = await opened()
  lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。", default: true })
  const lamp = CardId.make(light.id)
  await withServer(lib, async (base) => {
    const call = caller(base)
    const preview = async (card: string) => {
      const r = await call("prompt.preview", { card, input: "掌灯" })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      return r.body
    }
    // what the preview names is what a new story of the card is created with
    const storyPack = () => {
      const id = lib.stories.create(lamp)
      return lib.stories.list().find((s) => s.id === id)!.pack
    }
    const starter = await preview(lamp)
    assert.deepEqual(starter.pack, { id: "starter", name: "基础写作包", from: "default" })
    assert.equal(storyPack(), "starter")
    assert.deepEqual(starter.persona, { id: "monk", name: "行脚僧", from: "default" })
    const ferry = dirSource(new URL("../../../samples/ferry/", import.meta.url).pathname)
    await lib.cards.installFrom(ferry, { via: "file" })
    for (const card of [lifeOfPi.id, CardId.make("ferry")]) {
      const sample = await preview(card)
      assert.deepEqual(sample.persona, starter.persona)
      assert.doesNotMatch(JSON.stringify(sample.messages), /{{user}}/)
      const id = lib.stories.create(card)
      assert.equal(lib.view(card, id).layer.names.user, "行脚僧")
      await collect(lib.submit(id, { kind: "greet", greeting: 0 }))
      const opening = prose(lib.session(id).snapshot().nodes[0].turn)
      assert.doesNotMatch(opening, /{{user}}/)
      if (card === lifeOfPi.id) assert.match(opening, /早安，行脚僧/)
    }
    lib.cards.install({ ...light, id: "named", persona: { name: "阿良" } }, { via: "workshop" })
    lib.cards.install({ ...light, id: "unnamed", persona: { text: "无名剑客。独行。" } }, { via: "workshop" })
    assert.deepEqual((await preview("named")).persona, { name: "阿良", from: "card" })
    assert.deepEqual((await preview("unnamed")).persona, { label: "无名剑客。", from: "card" })

    // Disabling the player character warns on preserved persona and {{user}} without blocking shelf writes or toggles
    const ensembleId = CardId.make("ensemble-preserved")
    lib.cards.install(
      {
        ...light,
        id: ensembleId,
        hasPlayerCharacter: false,
        persona: { name: "阿良", text: "退隐刀客。" },
        greetings: [{ text: "夜色沉沉，{{user}}并未出场。" }],
        lore: [{ id: "rule", activation: "always", text: "群像叙事。" }],
      },
      { via: "workshop" },
    )
    lib.toggle("card", ensembleId, { kind: "entries", id: "rule", enabled: false })
    assert.equal(lib.cards.get(ensembleId).lore[0]?.enabled, false)
    assert.deepEqual(lib.cards.get(ensembleId).persona, { name: "阿良", text: "退隐刀客。" })
    const validated = await call("cards.validate", { card: lib.cards.get(ensembleId) })
    assert.equal(validated.body.ok, true)
    assert.deepEqual(
      validated.body.diagnostics.map((d) => `${d.level}:${d.rule}`),
      ["warn:persona-without-player", "warn:unbound-user"],
    )

    const { default: _, ...pack } = lib.packs.list().find((p) => p.id === "starter")!
    lib.packs.put({ ...pack, default: false })
    assert.deepEqual((await preview(lamp)).pack, {
      none: "the player has no default pack and picked none for this card, so a new story of it has none",
    })
    assert.equal(storyPack(), null)

    lib.packs.put({ id: "warm", name: "暖", entries: [{ id: "pov", activation: "always", text: "用第二人称写。" }] })
    lib.locals.pack(lamp, PackId.make("warm"))
    const picked = await preview(lamp)
    assert.deepEqual(picked.pack, { id: "warm", name: "暖", from: "pick" })
    assert.match(JSON.stringify(picked.messages), /用第二人称写。/)
    assert.equal(storyPack(), "warm")
    lib.locals.pack(lamp, null)
    assert.deepEqual((await preview(lamp)).pack, { none: "the player set this card to no pack" })
    assert.equal(storyPack(), null)

    // the size in the harness's tokens; the ceiling bounds the recent transcript alone, which holds no opening here
    assert.ok(picked.size.tokens > 0)
    assert.deepEqual(picked.size.transcript, { tokens: 0, ceiling: 64_000 })
    const pi = await preview(lifeOfPi.id)
    assert.ok(pi.size.transcript.tokens > 0 && pi.size.transcript.tokens < pi.size.tokens)
  })
})

test("an edit is drafted as changes at pointers into the card as read, an entry named by its id", async () => {
  const lib = await opened()
  await withServer(lib, async (base) => {
    const call = caller(base)
    const { revision, card } = (await call("cards.read", { card: lifeOfPi.id })).body
    const at = card.lore.findIndex((e) => e.id === "timeline")
    const drafted = await call("cards.draft", {
      edit: {
        card: lifeOfPi.id,
        revision,
        set: [
          { path: "/summary", value: "改过的摘要。" },
          { path: "/lore/timeline/layers/0", value: "改过的第一层。" },
        ],
      },
      summary: "改摘要和时间线的第一层",
    })
    assert.equal(drafted.body.ok, true, JSON.stringify(drafted.body.diagnostics))
    assert.deepEqual(
      drafted.body.changes.map((c) => c.path),
      ["/summary", `/lore/${at}/layers/0`],
    )
    const done = await fetch(`${base}/drafts/${drafted.body.draft.id}/open`, { method: "POST" })
    const body = (await done.json()) as { receipt: { receipt: { id: string } } }
    assert.equal(done.status, 200, JSON.stringify(body))
    const now = lib.cards.get(lifeOfPi.id)
    assert.equal(now.summary, "改过的摘要。")
    assert.equal(now.lore[at]?.layers?.[0], "改过的第一层。")
    assert.deepEqual(now.lore[at]?.layers?.slice(1), lifeOfPi.lore[at]?.layers?.slice(1))
    const undo = await fetch(`${base}/receipts/${body.receipt.receipt.id}/undo`, { method: "POST" })
    assert.equal(undo.status, 200, await undo.text())
    assert.equal(lib.cards.get(lifeOfPi.id).summary, lifeOfPi.summary)
  })
})
