import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import { card } from "../src/card-view.ts"
import { locals } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import { fetchCardOf, sameLocal } from "../src/wire.ts"

const row = (names: Record<string, string>): Local => ({
  id: "local",
  name: "渡口",
  card: CardId.make("ferry"),
  persona: null,
  names,
  tags: ["岸"],
})

test("a card read that leaves the local row as it was keeps the locals dictionary", async () => {
  let served = row({ place: "北岸" })
  globalThis.fetch = (async () =>
    Response.json({ id: "ferry", title: "渡口", local: served, layer: { products: [] } })) as unknown as typeof fetch
  const before = { ferry: row({ place: "北岸" }) }
  registry.set(locals, before)
  await fetchCardOf("ferry")
  assert.equal(registry.get(card)?.id, "ferry")
  assert.equal(registry.get(locals), before)
  served = row({ place: "南岸" })
  await fetchCardOf("ferry")
  assert.notEqual(registry.get(locals), before)
  assert.equal(registry.get(locals).ferry.names?.place, "南岸")
})

test("sameLocal compares every field of the row, names and tags by value", () => {
  assert.ok(sameLocal(row({ a: "1", b: "2" }), row({ b: "2", a: "1" })))
  assert.ok(!sameLocal(row({ a: "1" }), row({ a: "1", b: "2" })))
  assert.ok(!sameLocal(row({}), { ...row({}), tags: ["岸", "渡"] }))
  assert.ok(!sameLocal(row({}), { ...row({}), persona: undefined }))
  assert.ok(!sameLocal(undefined, row({})))
})
