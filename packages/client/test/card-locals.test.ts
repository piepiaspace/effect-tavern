import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import { card } from "../src/card-view.ts"
import { locals } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import { fetchCardOf, sameLocal } from "../src/wire.ts"

const row = (...tags: string[]): Local => ({ id: "local", name: "渡口", card: CardId.make("ferry"), tags })

test("a card read that leaves the local row as it was keeps the locals dictionary", async () => {
  let served = row("岸")
  globalThis.fetch = (async () =>
    Response.json({ id: "ferry", title: "渡口", local: served, layer: { products: [] } })) as unknown as typeof fetch
  const before = { ferry: row("岸") }
  registry.set(locals, before)
  await fetchCardOf("ferry")
  assert.equal(registry.get(card)?.id, "ferry")
  assert.equal(registry.get(locals), before)
  served = row("岸", "渡")
  await fetchCardOf("ferry")
  assert.notEqual(registry.get(locals), before)
  assert.deepEqual(registry.get(locals).ferry.tags, ["岸", "渡"])
})

test("sameLocal compares every field of the row, tags by value", () => {
  assert.ok(sameLocal(row("岸"), row("岸")))
  assert.ok(!sameLocal(row("岸"), row("岸", "渡")))
  assert.ok(!sameLocal(row("岸"), { ...row("岸"), name: "渡" }))
  assert.ok(!sameLocal(undefined, row()))
})
