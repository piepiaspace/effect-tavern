import { test } from "vite-plus/test"
import { PackId, PersonaId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
// `PATCH /stories/:id` (one story's own metadata, answered with its row alone) beside `PUT /stories/:id` (the session
// actions, answered with the listing): each endpoint one body type and one answer type. A patch is one data write
// that reads its own story's row back (the line walked for that story alone: app/test/page.test.ts sees the SQL), and
// no listing beside it.
import type { Listing, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open, type Data } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"

const setup = () => {
  const data = open(":memory:")
  const listed: (readonly [string, StoryId | undefined])[] = []
  const { list, patch } = data.stories
  const spied: Data = {
    ...data,
    stories: {
      ...data.stories,
      list: (card, only) => (listed.push(["list", only]), list(card, only)),
      patch: (id, change, checkPersona) => (listed.push(["patch", id]), patch(id, change, checkPersona)),
    },
  }
  const lib = library({ data: spied })
  lib.cards.install(chat, { via: "file" })
  lib.packs.put({ id: PackId.make("kit"), name: "Kit", entries: [{ id: "k", text: "KIT" }] })
  lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
  const wire = handle(lib)
  const send = (method: string, path: string, body: unknown) =>
    wire(new Request(`http://localhost${path}`, { method, body: JSON.stringify(body) }))
  return { data, lib, listed, send }
}

test("PATCH /stories/:id writes one story's metadata and answers its row alone, read off its own line", async () => {
  const { data, lib, listed, send } = setup()
  const others = [lib.stories.create(chat.id), lib.stories.create(chat.id)]
  const story = lib.stories.create(chat.id)
  assert.equal(data.stories.list(undefined, story)[0].dreaming, null, "a new story follows its card")
  for (const [body, check] of [
    [{ title: "  渡口 " }, (s: StoryRow) => s.title === "渡口"],
    [{ starred: true }, (s: StoryRow) => s.starred],
    [{ pack: "kit" }, (s: StoryRow) => s.pack === "kit"],
    [{ persona: "monk" }, (s: StoryRow) => s.persona === "monk"],
    [{ persona: null }, (s: StoryRow) => s.persona === null],
    [{ follow: true }, (s: StoryRow) => s.persona === null],
    [{ title: null, starred: false, pack: null }, (s: StoryRow) => !s.title && !s.starred && s.pack === null],
    [{ dreaming: false }, (s: StoryRow) => s.dreaming === false],
    [{ dreaming: true }, (s: StoryRow) => s.dreaming === true],
    [{ dreaming: null }, (s: StoryRow) => s.dreaming === null],
  ] as const) {
    listed.length = 0
    const r = await send("PATCH", `/stories/${story}`, body)
    assert.equal(r.status, 200, JSON.stringify(body))
    const answer = (await r.json()) as { story: StoryRow }
    assert.deepEqual(Object.keys(answer), ["story"])
    assert.ok(check(answer.story), JSON.stringify([body, answer.story]))
    assert.deepEqual(answer.story, { ...data.stories.list(undefined, story)[0], busy: null })
    assert.deepEqual(listed, [["patch", story]], JSON.stringify(body)) // one write, read back with it
  }
  for (const other of others) assert.deepEqual(data.stories.get(other)?.pack, "starter")
  // what PATCH refuses: a session action, a field it does not know, a mistyped value, a pack or persona not here
  for (const body of [{ open: true }, { useCardPack: true }, { color: "red" }, { starred: "yes" }, { dreaming: "off" }])
    assert.equal((await send("PATCH", `/stories/${story}`, body)).status, 400, JSON.stringify(body))
  assert.notEqual((await send("PATCH", `/stories/${story}`, { pack: "gone" })).status, 200)
  assert.equal((await send("PATCH", "/stories/999", { title: "x" })).status, 404)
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
  const reused = await send("PUT", `/stories/${story}`, { useCardPack: true })
  assert.equal(reused.status, 200)
  assert.equal(((await reused.json()) as Listing).current, story)
  for (const body of [{ title: "x" }, { open: true, starred: true }, { open: true, useCardPack: true }, {}])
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

test("stories.patch skips card loading on non-dreaming edits and succeeds when the card is gone", async () => {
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
    // Title/star/dreaming edits with no open session never load or prepare the card
    assert.equal(lib.stories.patch(story, { title: "雾港" }).title, "雾港")
    assert.equal(lib.stories.patch(story, { starred: true }).starred, true)
    assert.equal(lib.stories.patch(story, { dreaming: false }).dreaming, false)
    assert.equal(cardSnapshots, 0)

    // Even when the card is missing from the shelf, renaming/starring/resetting dreaming still succeeds
    hideCard = true
    assert.equal(lib.stories.patch(story, { title: "遗失卡片" }).title, "遗失卡片")
    assert.equal(lib.stories.patch(story, { dreaming: null }).dreaming, null)
    assert.equal(cardSnapshots, 0)
  } finally {
    data.close()
  }
})
