import { it } from "@effect/vitest"
import { CardId, PackId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
// A toggle over the wire (serve.ts, library.ts `toggle`, shelf.ts `edit`): the card toggle answers with the shelf row as
// it now stands, through the full card gate; the pack toggle with the pack. The card's view carries `timelineKey`,
// which a product or lexicon toggle leaves and a lore toggle moves.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { CardRow, CardView } from "@effect-tavern/runtime/src/library.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import assert from "node:assert/strict"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"

const card: Card = {
  ...chat,
  id: CardId.make("toggled"),
  products: [
    ...(chat.products ?? []).filter((p) => p.id !== "notes"),
    {
      id: ProductId.make("notes"),
      label: "事件摘要",
      role: "chronicle",
      shape: { kind: "text" },
      on: false,
      text: "What the scene settled.",
    },
  ],
  lore: [
    { id: "gate", text: "渡口旧事。" },
    // parked: an output format asked in the text passes the gate only while it is off (lint `inline-product`)
    { id: "backup", enabled: false, text: "在每轮末尾列出四个选项。" },
  ],
  lexicon: [{ id: "sigh", pattern: "不由得.{0,8}" }],
}

const setup = () => {
  const lib = library({ data: open(":memory:") })
  lib.cards.install(card, { via: "file" })
  const wire = handle(lib)
  const send = (path: string, body?: unknown, headers?: Record<string, string>) =>
    wire(
      new Request(`http://localhost${path}`, {
        ...(body !== undefined && { method: "PUT", body: JSON.stringify(body) }),
        ...(headers && { headers }),
      }),
    )
  const view = async (): Promise<CardView> => (await send(`/cards/${card.id}`)).json()
  const toggle = async (change: { kind: string; id: string; enabled: boolean }) => {
    const r = await send(`/cards/${card.id}/toggle`, change)
    return { status: r.status, body: await r.json() }
  }
  const row = (): CardRow => lib.cards.list().find((c) => c.id === card.id)!
  return { lib, send, view, toggle, row }
}

it("a card toggle answers with the row as it now stands", async () => {
  const { lib, view, toggle, row } = setup()
  const before = await view()
  assert.equal(typeof before.timelineKey, "string")
  assert.equal(before.origin.edited, undefined)

  const on = await toggle({ kind: "products", id: "notes", enabled: true })
  assert.equal(on.status, 200)
  assert.deepEqual(on.body, { ok: true, card: row() })
  assert.equal(on.body.card.origin.edited, true)
  assert.equal(lib.cards.get(card.id).products?.find((p) => p.id === "notes")?.on, true)
  // a product toggle reaches no timeline: the key stands
  assert.equal((await view()).timelineKey, before.timelineKey)

  // nor does a banned word: the polish stage is its only reader
  const word = await toggle({ kind: "lexicon", id: "sigh", enabled: false })
  assert.equal(word.status, 200)
  assert.equal(lib.cards.get(card.id).lexicon?.[0]?.enabled, false)
  assert.equal((await view()).timelineKey, before.timelineKey)

  // a toggle that changes nothing still answers with the row
  const again = await toggle({ kind: "products", id: "notes", enabled: true })
  assert.equal(again.status, 200)
  assert.deepEqual(again.body, { ok: true, card: row() })

  // a lore toggle changes what the gate reads: the key moves
  const off = await toggle({ kind: "entries", id: "gate", enabled: false })
  assert.equal(off.status, 200)
  assert.deepEqual(off.body, { ok: true, card: row() })
  assert.notEqual((await view()).timelineKey, before.timelineKey)
})

it("a toggle that enables an entry the gate refuses is card-invalid and writes nothing", async () => {
  const { lib, toggle } = setup()
  const refused = await toggle({ kind: "entries", id: "backup", enabled: true })
  assert.equal(refused.status, 400)
  assert.equal(refused.body.code, "card-invalid")
  assert.match(refused.body.message, /inline-product/)
  assert.equal(lib.cards.get(card.id).lore.find((e) => e.id === "backup")?.enabled, false)
})

it("a story's card view carries the same key as the library's", async () => {
  const { lib, send } = setup()
  const story = lib.stories.create(card.id)
  const r = await send("/card", undefined, { "x-tavern-story": String(story) })
  assert.equal(r.status, 200)
  const view: CardView = await r.json()
  assert.equal(view.timelineKey, lib.view(card.id, story).timelineKey)
})

it("a pack toggle answers with the pack as it now stands", async () => {
  const { lib, send } = setup()
  lib.packs.put({ id: PackId.make("p"), name: "P", entries: [{ id: "e", text: "Entry." }] })
  const r = await send("/packs/p/toggle", { kind: "entries", id: "e", enabled: false })
  assert.equal(r.status, 200)
  const body: { ok: true; pack: Layer } = await r.json()
  assert.equal(body.ok, true)
  assert.equal(body.pack.id, "p")
  assert.deepEqual(body.pack.entries, [{ id: "e", text: "Entry.", enabled: false }])
})
