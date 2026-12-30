import { test } from "vite-plus/test"
import { HatId, ModelId, PackId, PersonaId, ProviderId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
// `PATCH /stories/:id` (one story's own metadata and play choices, answered with its row alone) beside
// `PUT /stories/:id` (the session actions, answered with the listing): each endpoint one body type and one answer type.
import type { Listing, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open, type Data } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const setup = () => {
  const data = open(":memory:")
  const listed: (readonly [string, StoryId | undefined])[] = []
  const { list, patch } = data.stories
  const spied: Data = {
    ...data,
    stories: {
      ...data.stories,
      list: (card, only) => (listed.push(["list", only]), list(card, only)),
      patch: (id, change) => (listed.push(["patch", id]), patch(id, change)),
    },
  }
  const lib = library({ data: spied })
  lib.cards.install(chat, { via: "file" })
  lib.packs.put({
    id: PackId.make("kit"),
    name: "Kit",
    entries: [
      { id: "pov.first", tag: "perspective", text: "First", enabled: false },
      { id: "pov.third", tag: "perspective", text: "Third", enabled: true },
    ],
    theaters: [{ id: "aside", text: "Aside.", on: true }],
  })
  lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
  lib.hats.put({ id: HatId.make("h1"), name: "Hat 1" })
  lib.providers.put({
    id: ProviderId.make("p1"),
    name: "P1",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "http://localhost:1" } },
    models: [{ id: ModelId.make("m1") }],
  })
  const wire = handle(lib)
  const send = (method: string, path: string, body: unknown) =>
    wire(new Request(`http://localhost${path}`, { method, body: JSON.stringify(body) }))
  return { data, lib, listed, send }
}

test("PATCH /stories/:id writes one story's metadata and choices and answers its row alone", async () => {
  const { data, lib, listed, send } = setup()
  const others = [lib.stories.create(chat.id), lib.stories.create(chat.id)]
  const story = lib.stories.create(chat.id)
  for (const [body, check] of [
    [{ title: "  渡口 " }, (s: StoryRow) => s.title === "渡口"],
    [{ starred: true }, (s: StoryRow) => s.starred],
    [
      { pack: "kit" },
      (s: StoryRow) =>
        s.pack === "kit" && s.choices.palette.perspective === "pov.third" && s.choices.products["kit:aside"] === "auto",
    ],
    [{ palette: { perspective: "pov.first" } }, (s: StoryRow) => s.choices.palette.perspective === "pov.first"],
    [{ palette: { perspective: null } }, (s: StoryRow) => s.choices.palette.perspective === null],
    [{ products: { "kit:aside": "off" } }, (s: StoryRow) => s.choices.products["kit:aside"] === "off"],
    [{ names: { char: "船老大" } }, (s: StoryRow) => s.choices.names["char"] === "船老大"],
    [
      { persona: { kind: "persona", id: "monk" } },
      (s: StoryRow) => s.persona === "monk" && s.choices.persona.kind === "persona",
    ],
    [{ persona: { kind: "none" } }, (s: StoryRow) => s.persona === null && s.choices.persona.kind === "none"],
    [{ persona: { kind: "card" } }, (s: StoryRow) => s.persona === null && s.choices.persona.kind === "card"],
    [
      { narrator: { model: { provider: "p1", model: "m1" }, hat: "h1" } },
      (s: StoryRow) => s.choices.narrator?.model?.model === "m1" && s.choices.narrator?.hat === "h1",
    ],
    [
      { narrator: { hat: null } },
      (s: StoryRow) => s.choices.narrator?.model === undefined && s.choices.narrator?.hat === null,
    ],
    [{ narrator: null }, (s: StoryRow) => s.choices.narrator === undefined],
    [{ title: null, starred: false, pack: null }, (s: StoryRow) => !s.title && !s.starred && s.pack === null],
  ] as const) {
    listed.length = 0
    const r = await send("PATCH", `/stories/${story}`, body)
    assert.equal(r.status, 200, JSON.stringify(body))
    const answer = (await r.json()) as { story: StoryRow }
    assert.deepEqual(Object.keys(answer), ["story"])
    assert.ok(check(answer.story), JSON.stringify([body, answer.story]))
    const { contentRevision, ...row } = answer.story
    assert.equal(typeof contentRevision, "number")
    assert.deepEqual(row, { ...data.stories.list(undefined, story)[0], busy: null })
    assert.deepEqual(listed, [["patch", story]], JSON.stringify(body))
  }
  for (const other of others) assert.deepEqual(data.stories.get(other)?.pack, "starter")
  // what PATCH refuses: session action, unknown field, mistyped value, removed legacy fields
  for (const body of [
    { open: true },
    { color: "red" },
    { starred: "yes" },
    { dreaming: false },
    { budget: { ceiling: 6000 } },
    { follow: true },
    { policy: { dream: false } },
    { mediaAgents: [] },
    { persona: "monk" },
    { products: { "kit:aside": "invalid" } },
  ])
    assert.equal((await send("PATCH", `/stories/${story}`, body)).status, 400, JSON.stringify(body))
  assert.notEqual((await send("PATCH", `/stories/${story}`, { pack: "gone" })).status, 200)
  assert.notEqual((await send("PATCH", `/stories/${story}`, { narrator: { hat: "gone" } })).status, 200)
  assert.equal((await send("PATCH", "/stories/999", { title: "x" })).status, 404)
})

test("a story's choices survive a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-story-choices-"))
  const file = join(dir, "tavern.db")
  try {
    const before = open(file)
    const lib = library({ data: before })
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id, {
      palette: { perspective: "pov.first" },
      products: { "starter:options": "off" },
      names: { char: "阿青" },
    })
    await Effect.runPromise(lib.close)
    before.close()

    const data = open(file)
    const again = library({ data })
    try {
      const row = again.stories.list()[0]
      assert.equal(row.choices.palette.perspective, "pov.first")
      assert.equal(row.choices.products["starter:options"], "off")
      assert.equal(row.choices.names["char"], "阿青")
      const view = again.storyView(story)
      assert.equal(view.choices.palette.perspective, "pov.first")
      assert.equal(view.layer.theaters.find((t) => t.id === "options")?.mode, "off")
      assert.equal(again.view(chat.id).plan, undefined, "a card's view with no story has none")
    } finally {
      await Effect.runPromise(again.close)
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("PUT /stories/:id is the session actions alone, answered with the listing", async () => {
  const { lib, send } = setup()
  const story = lib.stories.create(chat.id)
  const opened = (await (await send("PUT", `/stories/${story}`, { open: true })).json()) as Listing
  assert.equal(opened.current, story)
  assert.deepEqual(
    opened.stories.map((s) => s.id),
    [story],
  )
  for (const body of [{ title: "x" }, { open: true, starred: true }, {}])
    assert.equal((await send("PUT", `/stories/${story}`, body)).status, 400, JSON.stringify(body))
  assert.equal((await send("PUT", "/stories/999", { open: true })).status, 404)
})

test("a /stories/:id path that cannot name a story is a 404 on every method", async () => {
  const { send } = setup()
  for (const [method, body] of [
    ["PUT", { open: true }],
    ["PATCH", { starred: true }],
    ["DELETE", undefined],
  ] as const) {
    const r = await send(method, "/stories/abc", body)
    assert.deepEqual([r.status, await r.json()], [404, { code: "not-found", message: "Invalid story ID" }], method)
  }
})

test("stories.patch skips card loading with no open session and succeeds when the card is gone", async () => {
  const data = open(":memory:")
  let cardSnapshots = 0
  let hideCard = false
  const spied: Data = {
    ...data,
    cards: {
      ...data.cards,
      row: (id) => (hideCard ? undefined : data.cards.row(id)),
      snapshot: (id) => (cardSnapshots++, hideCard ? null : data.cards.snapshot(id)),
    },
  }
  const lib = library({ data: spied })
  try {
    lib.cards.install(chat, { via: "file" })
    const story = lib.stories.create(chat.id)
    cardSnapshots = 0
    assert.equal(lib.stories.patch(story, { title: "雾港" }).title, "雾港")
    assert.equal(lib.stories.patch(story, { starred: true }).starred, true)
    assert.equal(lib.stories.patch(story, { names: { hero: "林" } }).choices.names["hero"], "林")
    assert.equal(cardSnapshots, 0)

    hideCard = true
    assert.equal(lib.stories.patch(story, { title: "遗失卡片" }).title, "遗失卡片")
    assert.equal(lib.stories.patch(story, { persona: { kind: "none" } }).choices.persona.kind, "none")
    assert.equal(cardSnapshots, 0)
  } finally {
    data.close()
  }
})
