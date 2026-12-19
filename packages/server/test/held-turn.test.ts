import { test } from "vite-plus/test"
import { CardId, PackId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// A turn held inside narrate while the card and the pack change under it (runtime session.ts `assemble`): the turn
// records on the assembly it began with, and the story's next request, its projections and its preview are on the
// card and pack as they now stand, with no session reopened and no node read in between.
import { fake, type Model } from "@effect-tavern/provider"
import type { FakeCall } from "@effect-tavern/provider/src/fake.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { Noded } from "@effect-tavern/runtime/src/log.ts"
import { defaultAnswer, readStage, type StageDoc } from "@effect-tavern/runtime/support/script.ts"
import assert from "node:assert/strict"
import { open, type Data } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { collect } from "./helpers.ts"

const card: Card = {
  id: CardId.make("held"),
  title: "Held",
  fiction: [{ id: "f", text: "雨夜的渡口。" }],
  greetings: [{ text: "门开了。" }],
  lore: [{ id: "gate", text: "OLD LORE 渡口旧事。" }],
  guard: [],
  theaters: [{ id: ProductId.make("notes"), text: "Summarize.", on: true }],
  state: {
    schema: {
      type: "object",
      properties: { score: { type: "integer", minimum: 0, maximum: 100 } },
      required: ["score"],
    },
    initial: { score: 1 },
  },
}
const moodPrompt = "TONE 这一幕的气氛"
const pack: Layer = {
  id: PackId.make("p"),
  name: "P",
  entries: [],
  theaters: [{ id: ProductId.make("aside"), text: "Aside.", on: true }],
}

/** The library over `data` with every `store(story).read()` counted: a read of the story's node table. */
const counting = (data: Data) => {
  const reads = { nodes: 0, cards: 0 }
  const counted: Data = {
    ...data,
    store: <T extends Noded>(story: StoryId) => {
      const s = data.store<T>(story)
      return { ...s, read: () => (reads.nodes++, s.read()) }
    },
    cards: { ...data.cards, snapshot: (id) => (reads.cards++, data.cards.snapshot(id)) },
  }
  return { counted, reads }
}

test("a held turn records on the assembly it began with; what follows is on the card and pack as they stand", async () => {
  const data = open(":memory:")
  const { counted, reads } = counting(data)
  const records: { doc: StageDoc; prompt: string }[] = []
  const base = fake((call) => {
    const doc = readStage(call)
    if (doc.phase === "record") records.push({ doc, prompt: JSON.stringify(call.prompt) })
    return defaultAnswer(doc, { notes: "N", aside: "A" })
  })
  // the first narrate waits on `release` once it has told `entered`
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let hold = true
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
  const lib = library({ data: counted, model: (phase) => (phase === "narrate" ? gated : base) })
  lib.cards.install(card, { via: "file" })
  lib.packs.put(pack)
  const story = StoryId.make(data.stories.create(card.id, null, false, pack.id))
  const wire = handle(lib)
  const send = (path: string, method = "GET", body?: unknown) =>
    wire(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "x-tavern-story": String(story), "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    )
  const save = async (change: (c: Card) => Card) => {
    const whole = lib.cards.whole(card.id)
    const r = await send(`/cards/${card.id}/whole`, "PUT", { card: change(whole.card), rev: whole.rev })
    assert.equal(r.status, 200)
  }

  await collect(lib.submit(story, { kind: "greet" }))
  const session = lib.session(story)
  const turn = collect(lib.submit(story, { kind: "advance", input: { text: "go" } }))
  await entered.promise

  // under the held turn: a pack theater toggle, a save of the card's lore and heading, a save of its state, a timeline
  assert.equal(
    (await send(`/packs/${pack.id}/toggle`, "PUT", { kind: "products", id: "aside", enabled: false })).status,
    200,
  )
  await save((c) => ({ ...c, heading: "score", lore: [{ id: "gate", text: "NEW LORE 渡口新事。" }] }))
  await save((c) => ({
    ...c,
    state: {
      schema: {
        type: "object",
        properties: {
          score: { type: "integer", minimum: 0, maximum: 100 },
          mood: { type: "integer", minimum: 0, maximum: 9, "x-prompt": moodPrompt },
        },
        required: ["score", "mood"],
      },
      initial: { score: 1, mood: 4 },
    },
  }))
  const during = await send("/nodes")
  assert.equal(during.status, 200)
  // a projection is on the card as it stands: the greeting, and the held turn's node written pending, are titled by
  // the heading the save gave the card
  assert.deepEqual(
    (await during.json()).nodes.map((n: { heading?: string; proseStatus?: string }) => [n.heading, n.proseStatus]),
    [
      ["1", "supplied"],
      ["1", "pending"],
    ],
  )

  release.resolve()
  const events = await turn
  assert.ok(!events.some((e) => e.kind === "error"), JSON.stringify(events.filter((e) => e.kind === "error")))
  // the held turn's record: the theaters and the state schema it began with
  assert.deepEqual(records.flatMap((r) => r.doc.asked).sort(), ["aside", "notes"])
  const heldSettlement = records.find((r) => Object.hasOwn(r.doc.schemas ?? {}, "state"))!
  assert.ok(heldSettlement && !heldSettlement.prompt.includes(moodPrompt))

  // after it: no session reopened, no node read, no card read; every request on the new card and pack
  assert.equal(lib.session(story), session)
  reads.nodes = 0
  reads.cards = 0
  const head = session.log.head!
  const timeline = await (await send("/nodes")).json()
  const context = await (await send(`/context?node=${head}`)).json()
  const preview = await send("/preview", "POST", { facet: "story", storyId: story })
  assert.equal(preview.status, 200)
  const previewed = JSON.stringify(await preview.json())
  assert.deepEqual(
    timeline.nodes.map((n: { heading?: string }) => n.heading),
    ["1", "1"],
  )
  assert.equal((session.node(head).state as { mood: number }).mood, 4)
  assert.deepEqual(context.state, { score: 1, mood: 4 })
  assert.ok(previewed.includes("NEW LORE") && !previewed.includes("OLD LORE"))
  records.length = 0
  const next = await collect(lib.submit(story, { kind: "advance", input: { text: "again" } }))
  assert.ok(!next.some((e) => e.kind === "error"))
  assert.deepEqual(
    records.flatMap((r) => r.doc.asked),
    ["notes"],
  ) // the pack's theater is off
  const afterSettlement = records.find((r) => Object.hasOwn(r.doc.schemas ?? {}, "state"))!
  assert.ok(afterSettlement && afterSettlement.prompt.includes(moodPrompt)) // the state prompt the save added
  assert.deepEqual(reads, { nodes: 0, cards: 0 })
  data.close()
})
