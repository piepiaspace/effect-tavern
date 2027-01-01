import { test } from "vite-plus/test"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
// The shelf through its interface (src/shelf.ts) and the routes over it: an install comes with no card, a card arrives
// as text or as a value through one gate, an id is never taken over without being asked, removing a card takes its
// stories and local row with it, and what a card was is what it exports as.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { facets } from "@effect-tavern/runtime/src/assembly.ts"
import { checkCard, printCard, scaffold } from "@effect-tavern/runtime/support/author.ts"
import { bare, chat, full as complete, verbatim } from "../../runtime/test/cards/index.ts"
import { media, writeMedia } from "../../runtime/test/cards/media.ts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { textSource, zipSource } from "@effect-tavern/runtime/src/bundle.ts"
import { open } from "../src/data.ts"
import { sourceForPath } from "../src/read-source-dir.ts"
import { Refused, shelf } from "../src/shelf.ts"
import { tavern } from "../src/tavern.ts"
import { node } from "../src/wire.ts"

const refused =
  (code: Refused["code"]) =>
  (e: unknown): e is Refused =>
    e instanceof Refused && e.code === code
const file = { via: "file" } as const

test("a shelf installs, replaces and removes cards", async () => {
  const data = open(":memory:")
  const removed: string[] = []
  const cards = shelf(data, { removing: (id) => removed.push(id) })
  assert.deepEqual(cards.list(), []) // the program comes with none

  // a card file's text, as it is: the row carries what the shelf draws and how the card got here
  const text = printCard(complete)
  const row = cards.install(text, file)
  const full = cards.get(complete.id)
  assert.deepEqual(row, {
    id: complete.id,
    title: complete.title,
    summary: complete.summary,
    facets: facets(full),
    origin: file,
  })
  assert.deepEqual(cards.list(), [row])
  assert.ok(cards.has(complete.id) && !cards.has("none"))
  assert.throws(() => cards.get(CardId.make("none")), refused("no-card"))

  // the same id again is refused until the caller says it is the same card; a value installs like a text
  assert.throws(() => cards.install(text, file), refused("card-exists"))
  assert.throws(() => cards.install(full, file), refused("card-exists"))
  assert.equal(cards.install({ ...full, title: "改名" }, file, { replace: true }).title, "改名")
  assert.equal(cards.install(JSON.stringify(full), file, { replace: true }).title, full.title) // JSON is a card file too
  // what the shelf holds prepared is the card as last written, weighed by its stored json
  const held = cards.prepared(complete.id)
  assert.deepEqual([held.card, held.bytes], [full, data.cards.snapshot(complete.id)!.json.length])

  // the gate: text that is no document, a document that is no card, a card the lint refuses. Nothing is written.
  for (const bad of ["{ unclosed", "just: a map", { ...full, state: { schema: "wrong" } }, { ...full, guard: [" "] }]) {
    assert.throws(() => cards.install(bad, file, { replace: true }), refused("card-invalid"))
    assert.deepEqual(cards.get(complete.id), full)
  }
  assert.throws(
    () => cards.install({ ...full, id: "blank", guard: [" "] }, file),
    /error empty-text guard\[0\]: /, // every error line, as the lint words it
  )
  assert.ok(!cards.has("blank"))
  // an id is the card's address on the wire and in a file name: same rule across scaffold, checkCard, and Shelf.install
  for (const id of ["a.b", "竹林", "竹林-2.0_b"]) {
    const yaml = scaffold(id)
    assert.deepEqual(checkCard(yaml).diagnostics, [], id)
    assert.equal(cards.install(yaml, file).id, id)
    cards.remove(CardId.make(id))
  }
  for (const id of ["a:b", ".", "..", "", "a/b", "a b", "a?b", "a#b"]) {
    assert.throws(() => scaffold(id), /card id/i, JSON.stringify(id))
    const candidate = { ...chat, id }
    const checked = checkCard(Bun.YAML.stringify(candidate)).diagnostics.filter((d) => d.level === "error")
    assert.ok(
      checked.some((d) => d.rule === "schema" && d.path === "id" && /card id/i.test(d.message)),
      JSON.stringify(id),
    )
    assert.throws(
      () => cards.install(candidate, file),
      (e) => refused("card-invalid")(e) && /error schema id:.*card id/i.test(e.message),
      JSON.stringify(id),
    )
    assert.ok(!cards.has(id))
  }

  // a card is its file again (with its own pictures, the media card's), and that file is the same card
  const dir = mkdtempSync(join(tmpdir(), "shelf-"))
  try {
    const paths = [complete, bare].map((card) => {
      const path = join(dir, `${card.id}.yaml`)
      writeFileSync(path, printCard(card))
      return path
    })
    for (const path of [...paths, writeMedia(join(dir, "media"))]) {
      const card = await cards.installFrom(await sourceForPath(path), file, { replace: true })
      const before = cards.get(card.id)
      const back = await cards.exportFile(card.id)
      assert.equal(back.zip !== undefined, card.id === media.id, path)
      await cards.installFrom(back.zip ? zipSource(back.zip) : textSource(back.text), file, { replace: true })
      assert.deepEqual(cards.get(card.id), before, path)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  // and so is a card of awkward text, compared whole: what it carries, not how much, is what a file has to keep (#254)
  cards.install(verbatim, file)
  cards.install(cards.text(verbatim.id), file, { replace: true })
  assert.deepEqual(cards.get(verbatim.id), verbatim)
  cards.remove(verbatim.id)
  assert.throws(() => cards.text(CardId.make("none")), refused("no-card"))

  // remove: takes the card's stories and the player's local row on it along in one step
  const story = data.stories.create(media.id)
  data.locals.put({ id: "local", name: media.id, card: media.id, tags: ["x"] })
  removed.length = 0
  cards.remove(media.id)
  assert.deepEqual(
    [cards.has(media.id), data.stories.get(story), data.stories.list(media.id), data.locals.get(media.id), removed],
    [false, undefined, [], undefined, [media.id]],
  )
  assert.throws(() => cards.remove(media.id), refused("no-card"))
})

// The workshop writes the shelf itself: a blank card is a card at once, and a save is the card whole through the gate.
// A card that arrived from elsewhere keeps its origin and is marked edited; one that began here is the workshop's.
test("The workshop writes the shelf itself: a blank card is a card at once", () => {
  const data = open(":memory:")
  const cards = shelf(data)
  // New: on the shelf with nothing in it, under an id of its own, and the gate has nothing to say of it
  const made = cards.create()
  const empty: Card = {
    id: made.id,
    fiction: [],
    greetings: [],
    lore: [],
    guard: [],
  }
  assert.deepEqual([made.title, made.origin, cards.get(made.id)], [made.id, { via: "workshop" }, empty])
  const named = cards.create(" 未命名卡片 ") // the client's word for a card without a name, until its author gives one
  assert.deepEqual([named.id === made.id, named.title, cards.get(named.id).title], [false, "未命名卡片", "未命名卡片"])
  // a save is the card: prose, an opening and an entry, in force as written; saved again unchanged it writes nothing
  const written: Card = {
    ...empty,
    title: "雨夜",
    fiction: [{ id: "s1", label: "镇子", text: "雨停了。" }],
    greetings: [{ text: "门开了。" }],
    lore: [{ id: "盐帮", layers: ["盐帮是城里最大的帮会。"], unlock: { all: [] }, offer: { any: [] } }],
  }
  assert.deepEqual(
    [cards.save(made.id, written).title, cards.get(made.id), cards.save(made.id, written).origin],
    ["雨夜", written, { via: "workshop" }],
  )
  // what the gate refuses is not written, and the card on the shelf stands: an empty block, another card's id
  assert.throws(() => cards.save(made.id, { ...written, fiction: [{ id: "s1", text: " " }] }), refused("card-invalid"))
  assert.throws(() => cards.save(made.id, { ...written, id: "other" }), refused("card-invalid"))
  assert.throws(() => cards.save(CardId.make("none"), { ...written, id: "none" }), refused("no-card"))
  // text that is not text (half of a surrogate pair) is refused in words, by a save and by an install alike: no card
  // file could carry it back (#254). A file spells it only as an escape (`"\ud800"`), which Bun.YAML already stops at;
  // the app's `yaml` reads it, and the gate refuses it there (app test/page.test.ts).
  const broken = { ...written, fiction: [{ id: "s1", text: "雨\ud800停了。" }] }
  const halved = (e: unknown) =>
    refused("card-invalid")(e) && /^error broken-text fiction\[0\]\.text: .*lone UTF-16 surrogate/m.test(e.message)
  assert.throws(() => cards.save(made.id, broken), halved)
  assert.throws(() => cards.install({ ...broken, id: "halved" }, file), halved)
  assert.throws(() => cards.install(JSON.stringify({ ...broken, id: "halved" }), file), refused("card-invalid"))
  assert.ok(!cards.has("halved"))
  assert.deepEqual(cards.get(made.id), written)
  // a save names the revision it was written from: one that the card has moved past is refused, and a save that
  // changes nothing moves no revision
  const { rev } = cards.whole(made.id)
  assert.deepEqual(
    [cards.whole(made.id).card, cards.save(made.id, written, rev).id, cards.whole(made.id).rev],
    [written, made.id, rev],
  )
  cards.save(made.id, { ...written, title: "雨夜二" }, rev)
  assert.notEqual(cards.whole(made.id).rev, rev)
  assert.throws(() => cards.save(made.id, { ...written, title: "旧页" }, rev), refused("card-changed"))
  assert.equal(cards.get(made.id).title, "雨夜二")
  cards.install({ ...written, title: "终端装的" }, { via: "file" }, { replace: true }) // from a terminal, meanwhile
  assert.throws(() => cards.save(made.id, written, rev), refused("card-changed"))

  cards.install(chat, { via: "depot", depot: "https://cards.example/", version: "1.0" })
  assert.deepEqual(cards.save(chat.id, chat).origin, { via: "depot", depot: "https://cards.example/", version: "1.0" })
  assert.deepEqual(cards.save(chat.id, { ...chat, title: "改过" }).origin, {
    via: "depot",
    depot: "https://cards.example/",
    version: "1.0",
    edited: true,
  })
  assert.equal(cards.get(chat.id).title, "改过")
})

// The routes: the same refusals by status and code, the export as a file, and a card's view carrying whose it is.
test("The routes: the same refusals by status and code, the export as a file", async () => {
  const t = tavern({ data: open(":memory:") })
  const server = createServer(node(t.handler)).listen(0)
  const base = `http://localhost:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, body?: string) => {
    const r = await fetch(base + path, { method, ...(body !== undefined && { body }) })
    return [r.status, (await r.json()) as Record<string, unknown>] as const
  }
  try {
    assert.deepEqual(await call("GET", "/cards"), [200, [] as never])
    const yaml = printCard({ ...complete, id: CardId.make("routed"), title: "测试" })
    const [status, made] = await call("POST", "/cards", yaml)
    const row = { ...t.lib.cards.list()[0], facets: JSON.parse(JSON.stringify(t.lib.cards.list()[0].facets)) }
    assert.deepEqual([status, made], [200, { card: row, cards: [row] }])
    assert.deepEqual(row.origin, { via: "file" })
    assert.deepEqual(
      (await call("POST", "/cards", yaml)).map((x) => (typeof x === "number" ? x : x["code"])),
      [409, "card-exists"],
    )
    assert.equal((await call("POST", "/cards?replace=1", yaml))[0], 200)
    assert.deepEqual((await call("POST", "/cards", "id: nope"))[1]["code"], "card-invalid")
    assert.equal((await call("POST", "/cards", ""))[0], 400)

    const view = (await call("GET", "/cards/routed"))[1]
    assert.deepEqual([view["origin"], view["version"], view["source"]], [{ via: "file" }, "1.0", "hand"])

    const exported = await fetch(`${base}/cards/routed/export.yaml`)
    assert.deepEqual(
      [exported.status, exported.headers.get("content-type"), exported.headers.get("content-disposition")],
      [
        200,
        "application/yaml; charset=utf-8",
        `attachment; filename="__.yaml"; filename*=UTF-8''${encodeURIComponent("测试.yaml")}`,
      ],
    )
    assert.equal(await exported.text(), t.lib.cards.text(CardId.make("routed")))
    assert.equal((await fetch(`${base}/cards/none/export.yaml`)).status, 404)

    const story = t.lib.stories.create(CardId.make("routed"))
    t.lib.session(story) // open in memory: removing the card drops the session and its story cleanly
    assert.deepEqual(await call("DELETE", "/cards/routed"), [200, [] as never])
    assert.equal(t.lib.exists(story), false)
    assert.deepEqual(
      (await call("DELETE", "/cards/routed")).map((x) => (typeof x === "number" ? x : x["code"])),
      [404, "no-card"],
    )
    assert.equal((await call("GET", "/cards/routed"))[0], 404)
    // the workshop's three: a blank card on the shelf, the card whole, and the card written whole through the gate
    const [, fresh] = await call("POST", "/cards/new", JSON.stringify({ title: "未命名卡片" }))
    const id = (fresh["card"] as { id: string }).id
    assert.deepEqual(
      [fresh["card"], (fresh["cards"] as unknown[]).length],
      [{ id, title: "未命名卡片", facets: t.lib.cards.list()[0].facets, origin: { via: "workshop" } }, 1],
    )
    const exportedNamed = await fetch(`${base}/cards/${id}/export.yaml`)
    assert.equal(
      exportedNamed.headers.get("content-disposition"),
      `attachment; filename="_____.yaml"; filename*=UTF-8''${encodeURIComponent("未命名卡片.yaml")}`,
    )
    const [, bare] = await call("POST", "/cards/new") // no body: a card named by its id
    const bareId = (bare["card"] as { id: string }).id
    const exportedBare = await fetch(`${base}/cards/${bareId}/export.yaml`)
    assert.equal(
      exportedBare.headers.get("content-disposition"),
      `attachment; filename="${bareId}.yaml"; filename*=UTF-8''${bareId}.yaml`,
    )
    t.lib.cards.remove(CardId.make(bareId))
    const whole = `/cards/${id}/whole`
    const [, read] = await call("GET", whole)
    assert.deepEqual(read, { ...t.lib.cards.whole(CardId.make(id)) })
    const next = { ...read["card"], title: "雨夜", fiction: [{ id: "s1", text: "雨停了。" }] }
    const put = (card: unknown, rev?: unknown) => call("PUT", whole, JSON.stringify({ card, rev }))
    const [saved, answer] = await put(next, read["rev"])
    assert.deepEqual(
      [saved, (answer["card"] as { title: string }).title, t.lib.cards.get(CardId.make(id))],
      [200, "雨夜", next],
    )
    assert.deepEqual([answer["rev"] === read["rev"], answer["rev"]], [false, t.lib.cards.whole(CardId.make(id)).rev])
    // the revision it was read at is gone: a page that has not seen this save does not write over it
    assert.deepEqual(
      (await put({ ...next, title: "旧页" }, read["rev"])).map((x) => (typeof x === "number" ? x : x["code"])),
      [409, "card-changed"],
    )
    assert.equal(t.lib.cards.get(CardId.make(id)).title, "雨夜")
    assert.equal((await put({ ...next, title: "雨夜二" }))[0], 200) // no revision named: the caller's own word
    assert.equal((await put(next, t.lib.cards.whole(CardId.make(id)).rev))[0], 200)
    assert.deepEqual(
      (await put({ ...next, greetings: [{ text: "" }] })).map((x) => (typeof x === "number" ? x : x["code"])),
      [400, "card-invalid"],
    )
    assert.deepEqual(t.lib.cards.get(CardId.make(id)), next) // a refused save leaves the card as it was
    assert.equal((await call("GET", "/cards/none/whole"))[0], 404)
    assert.equal((await call("PUT", "/cards/none/whole", JSON.stringify({ card: next })))[0], 404)
    assert.deepEqual(await call("DELETE", `/cards/${id}`), [200, [] as never])
    // an unsupported method on a card or depot route is not a story's to answer
    for (const [method, path] of [
      ["PUT", "/cards/routed"],
      ["POST", "/cards?replace=true"],
      ["POST", "/cards/routed/whole"],
      ["PUT", "/depots/x"],
    ] as const)
      assert.deepEqual(
        await call(method, path),
        [404, { code: "not-found", message: "not found" }],
        `${method} ${path}`,
      )
    // No card is built in (#352): the free-chat route is gone, and a player's card whose id is `_free-chat` is a card
    // like any other, installed, replaced and played as one
    assert.deepEqual(await call("POST", "/cards/free-chat"), [404, { code: "not-found", message: "not found" }])
    const named = { ...chat, id: CardId.make("_free-chat"), title: "旧角色卡" }
    const [namedStatus, namedInstalled] = await call("POST", "/cards", JSON.stringify(named))
    assert.deepEqual([namedStatus, (namedInstalled["card"] as { origin: unknown }).origin], [200, { via: "file" }])
    assert.equal((await call("POST", "/cards?replace=1", JSON.stringify({ ...named, title: "新角色卡" })))[0], 200)
    assert.equal(t.lib.cards.get(named.id).title, "新角色卡")
    const [storyStatus, storyListing] = await call("POST", "/stories", JSON.stringify({ card: named.id }))
    assert.equal(storyStatus, 200)
    assert.equal((await call("DELETE", `/stories/${storyListing["current"] as number}`))[0], 200)
    assert.deepEqual(await call("DELETE", `/cards/${named.id}`), [200, [] as never])
  } finally {
    server.close()
  }
})
