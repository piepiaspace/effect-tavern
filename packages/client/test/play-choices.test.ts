import { test } from "vite-plus/test"
import {
  CardId,
  HatId,
  ModelId,
  PackId,
  PersonaId,
  ProductId,
  ProviderId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
// What the player has chosen to play on (play-choices.ts): a story's choices are shown as they are asked for and written
// to that story alone; a card with no story to show keeps a draft of its own, which follows the pack it was picked off
// and lets go of what has left the library.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { changeChoices, defaultStoryChoices, type StoryChoicesDraft } from "@effect-tavern/runtime/src/layer.ts"
import assert from "node:assert/strict"
import { flush } from "solid-js"
import { NARRATOR } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { card } from "../src/card-view.ts"
import { agents, hats, packs, personas, providers, stories, type Pack } from "../src/library.ts"
import {
  choose,
  chooseNarrator,
  draftOf,
  dropDraft,
  namesInPlay,
  narration,
  outputs,
  play,
} from "../src/play-choices.ts"
import { tabs } from "../src/tab-state.ts"
import { makeStoryRow, rolesOn, running, servedCard } from "./fixtures.ts"

const SHORE = CardId.make("shore")
const HILL = CardId.make("hill")
const HARBOUR = PackId.make("harbour")
const PLAIN = PackId.make("plain")
const pair = (model: string) => ({ provider: ProviderId.make("p"), model: ModelId.make(model) })
const cardOf = (id: CardId): Card => ({
  id,
  title: id,
  names: { place: "渡口" },
  persona: { name: "守夜人" },
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  theaters: [{ id: ProductId.make("aside"), text: "A side scene." }],
})
const harbour: Pack = {
  id: HARBOUR,
  name: "Harbour",
  names: { place: "雾港" },
  entries: [
    { id: "near", text: "Near.", tag: "perspective", activation: "always" },
    { id: "far", text: "Far.", tag: "perspective", enabled: false, activation: "always" },
  ],
  theaters: [{ id: ProductId.make("letters"), text: "A letter." }],
}
const plain: Pack = { id: PLAIN, name: "Plain" }
const scout = { id: PersonaId.make("scout"), name: "阿青", text: "" }
const hat = { id: HatId.make("hat"), name: "Hat" }

const sent: { readonly path: string; readonly change: StoryChoicesDraft }[] = []
let answer: Promise<void> | undefined
let refuse = false
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const path = (input instanceof Request ? input.url : String(input)).replace(/^.*\/api/, "")
  if (init?.method !== "PATCH") return Response.json(servedCard(cardOf(SHORE)))
  const change = JSON.parse(init.body as string) as StoryChoicesDraft
  sent.push({ path, change })
  await answer
  if (refuse) return Response.json({ message: "no" }, { status: 400 })
  const row = registry.get(stories)!.stories.find((s) => path === `/stories/${s.id}`)!
  const pack = [harbour, plain].find((p) => p.id === change.pack)
  return Response.json({ story: { ...row, choices: changeChoices(row.choices, change, cardOf(SHORE), pack) } })
}) as typeof fetch

const row = (id: number) =>
  makeStoryRow({ id: StoryId.make(id), card: SHORE, choices: defaultStoryChoices(cardOf(SHORE), harbour, null) })
/** `story`: the reader on it; null: the card's page, with no story to show. */
const at = (id: CardId, story: number | null) => {
  const on = story === null ? null : StoryId.make(story)
  registry.set(tabs, {
    list: [{ chat: null, id: 1, story: on, card: id, page: on === null ? "card" : "reader", under: [] }],
    active: 1,
  })
  registry.set(card, servedCard(cardOf(id)))
}
const start = () => {
  sent.length = 0
  answer = undefined
  refuse = false
  for (const id of [SHORE, HILL]) dropDraft(id)
  registry.set(packs, [harbour, plain])
  registry.set(personas, [scout])
  registry.set(hats, [hat])
  registry.set(providers, [
    {
      id: ProviderId.make("p"),
      name: "P",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: {},
      models: [{ id: ModelId.make("one") }],
    },
  ])
  registry.set(agents, rolesOn({ [NARRATOR]: running(pair("role"), "narrate") }))
  registry.set(stories, { current: StoryId.make(1), stories: [row(1), row(2)] })
}
/** The draft as it stands once what was written is seen. */
const draft = (id: CardId) => (flush(), draftOf(id))
const choices = () => registry.get(play)!.choices

test("a story's change is shown at once, written to it alone, and taken back when it is refused", async () => {
  start()
  at(SHORE, 1)
  const held = Promise.withResolvers<void>()
  answer = held.promise
  const asked = choose({ palette: { perspective: "far" } })
  assert.equal(choices().palette.perspective, "far")
  assert.equal(registry.get(stories)!.stories[0].choices.palette.perspective, "near")
  held.resolve()
  await asked
  assert.deepEqual(sent, [{ path: "/stories/1", change: { palette: { perspective: "far" } } }])
  assert.equal(choices().palette.perspective, "far")
  at(SHORE, 2)
  assert.equal(choices().palette.perspective, "near")
  assert.equal(draft(SHORE), undefined)

  refuse = true
  await choose({ palette: { perspective: null } })
  assert.equal(choices().palette.perspective, "near")
})

test("a card's draft is its own, writes nothing, and goes when dropped", async () => {
  start()
  at(SHORE, null)
  await choose({ persona: { kind: "persona", id: scout.id } })
  await choose({ pack: HARBOUR })
  assert.deepEqual(draft(SHORE), { persona: { kind: "persona", id: scout.id }, pack: HARBOUR })
  assert.deepEqual(registry.get(namesInPlay), { place: "雾港", user: "阿青" })
  at(HILL, null)
  assert.equal(draft(HILL), undefined)
  assert.deepEqual(registry.get(namesInPlay), { place: "渡口", user: "守夜人" })
  assert.deepEqual(sent, [])
  dropDraft(SHORE)
  assert.equal(draft(SHORE), undefined)
})

test("what is picked off a pack names that pack, and another pack lets go of it but not of the card's own", async () => {
  start()
  at(SHORE, null)
  await choose({ pack: HARBOUR })
  await choose({ palette: { perspective: "far" } })
  await choose({ products: { "harbour:letters": "off" } })
  await choose({ products: { "card:aside": "manual" } })
  assert.deepEqual(draft(SHORE), {
    pack: HARBOUR,
    palette: { perspective: "far" },
    products: { "harbour:letters": "off", "card:aside": "manual" },
  })
  assert.deepEqual(
    registry.get(outputs).map((o) => [o.from, o.id, o.mode]),
    [
      ["card", "aside", "manual"],
      ["harbour", "letters", "off"],
    ],
  )
  await choose({ pack: PLAIN })
  assert.deepEqual(draft(SHORE), { pack: PLAIN, products: { "card:aside": "manual" } })
})

test("a draft lets go of what has left the library: the server would refuse the story", async () => {
  start()
  at(SHORE, null)
  await choose({ pack: HARBOUR, palette: { perspective: "far" }, products: { "card:aside": "off" } })
  await choose({ persona: { kind: "persona", id: scout.id } })
  await chooseNarrator({ model: pair("one"), hat: hat.id })
  registry.set(packs, [plain])
  registry.set(personas, [])
  registry.set(hats, [])
  registry.set(providers, [])
  assert.deepEqual(draft(SHORE), { products: { "card:aside": "off" }, narrator: null })
})

test("the narrator follows its role until the story takes a model or a template, and again after", async () => {
  start()
  at(SHORE, null)
  assert.deepEqual(registry.get(narration).model, pair("role"))
  await chooseNarrator({ model: pair("one") })
  await chooseNarrator({ hat: null })
  assert.deepEqual(registry.get(narration).own, { model: pair("one"), hat: null })
  assert.equal(registry.get(narration).hat, undefined)
  await chooseNarrator({ model: undefined })
  assert.deepEqual(draft(SHORE), { narrator: { hat: null } })
  await chooseNarrator({ hat: undefined })
  assert.deepEqual(registry.get(narration).own, {})
  assert.deepEqual(registry.get(narration).model, pair("role"))
})

test("chooseNarrator strips deleted hats or removed models before sending PATCH /stories/:id", async () => {
  start()
  const staleRow = makeStoryRow({
    id: StoryId.make(1),
    card: SHORE,
    choices: {
      ...defaultStoryChoices(cardOf(SHORE), harbour, null),
      narrator: { model: pair("one"), hat: hat.id },
    },
  })
  registry.set(stories, { current: StoryId.make(1), stories: [staleRow, row(2)] })
  at(SHORE, 1)
  // Hat is removed from library while the story row hasn't refreshed yet
  registry.set(hats, [])
  await chooseNarrator({ model: undefined })
  assert.deepEqual(sent, [{ path: "/stories/1", change: { narrator: null } }])
})
