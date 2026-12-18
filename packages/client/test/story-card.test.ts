// `storyCard` (card-view.ts) on the browser build of Solid, over the ferry sample's card view: which card the reader draws
// by, and that a card read again preserves keyed row identities (id, or path for a rule field) while propagating edits.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { parseCard } from "@effect-tavern/runtime/support/author.ts"
import { flush } from "solid-js"
import { card, storyCard } from "../src/card-view.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { ferryShelf, storyRow } from "./media-fixtures.ts"

const ferryYaml = readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")
const { meta, ...projection } = cardView(validateCard(parseCard(ferryYaml)).card!)
/** A fresh read of the ferry card's view, as `GET /card` answers it: no object shared with the last one. */
const ferry = (): CardView => structuredClone({ ...meta, ...projection, ...ferryShelf })
const other = (): CardView => ({ ...ferry(), id: CardId.make("other"), title: "另一张卡" })
const onStory = (id: number) =>
  registry.set(stories, { current: StoryId.make(id), stories: [storyRow(10, "ferry"), storyRow(20, "other")] })

test("storyCard draws the open story's card and holds it while another card is browsed or busy stages change", () => {
  registry.set(stories, null)
  registry.set(card, ferry())
  flush()
  assert.equal(storyCard.current?.id, undefined, "no story open: no card to draw")

  onStory(10)
  flush()
  assert.equal(storyCard.current?.id, "ferry")

  // a shelf card's page over the reader: `card` is the other card, the reader keeps its own
  registry.set(card, other())
  flush()
  assert.equal(storyCard.current?.id, "ferry")

  // a turn's stages rewrite the open story's row in `stories`: the held card stays intact
  const listing = (busy: StoryRow["busy"]) => ({
    current: StoryId.make(10),
    stories: [{ ...storyRow(10, "ferry"), busy }, storyRow(20, "other")],
  })
  for (const busy of ["lookup", "narrate", "record", null] as const) {
    registry.set(stories, listing(busy))
    flush()
    assert.equal(storyCard.current?.id, "ferry")
  }

  // the story moves to the other card while the ferry card is still in `card`: nothing of ferry is drawn
  registry.set(card, ferry())
  flush()
  onStory(20)
  flush()
  assert.equal(storyCard.current?.id, undefined)
  registry.set(card, other())
  flush()
  assert.equal(storyCard.current?.id, "other")

  onStory(10)
  registry.set(card, ferry())
  flush()
  assert.equal(storyCard.current?.id, "ferry", "a story back on its card draws it again")
})

test("a card read again keeps every keyed row and propagates leaf edits in place", () => {
  onStory(10)
  registry.set(card, ferry())
  flush()
  const view = storyCard.current!
  // every nested list the reader reads has a key: `id`, or `path` for a rule field
  const rows = () => ({
    theater: view.layer.theaters.find((p) => p.id === "inner"),
    view: view.views?.find((v) => v.id === "ferry_hud"),
    catalog: view.catalogs?.find((c) => c.id === "crossings"),
    item: view.catalogs?.find((c) => c.id === "crossings")?.items[0],
  })
  const before = rows()
  for (const [name, row] of Object.entries(before)) assert.ok(row, `the ferry card has a ${name} row`)

  // a fresh but equal answer: every row keeps its identity
  registry.set(card, ferry())
  flush()
  const same = rows()
  for (const key of Object.keys(before) as (keyof typeof before)[])
    assert.equal(same[key], before[key], `${key} keeps its identity`)

  // one theater switched on (`inner` ships off)
  const switched = ferry()
  const i = switched.layer.theaters.findIndex((p) => p.id === "inner")
  ;(switched.layer.theaters as { on?: boolean }[])[i] = { ...switched.layer.theaters[i], on: true }
  registry.set(card, switched)
  flush()
  assert.equal(view.layer.theaters.find((p) => p.id === "inner")?.on, true)

  // the theaters reordered: each row follows its id
  const turned = ferry()
  ;(turned.layer.theaters as unknown[]).reverse()
  registry.set(card, turned)
  flush()
  assert.equal(
    view.layer.theaters.find((p) => p.id === "inner"),
    before.theater,
    "a moved row keeps its identity",
  )

  // a view's css edited under the same id: the same view object, its css new
  const restyled = ferry()
  const hud = restyled.views!.findIndex((v) => v.id === "ferry_hud")
  ;(restyled.views as unknown as { css?: string }[])[hud] = { ...restyled.views![hud], css: ".hud { color: red }" }
  registry.set(card, restyled)
  flush()
  assert.equal(view.views?.find((v) => v.id === "ferry_hud")?.css, ".hud { color: red }")
  assert.equal(
    view.views?.find((v) => v.id === "ferry_hud"),
    before.view,
  )
})
