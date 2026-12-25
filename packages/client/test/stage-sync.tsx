// The stage's reads over the real server (test/ui.ts mounts tavern() on an in-memory library): the whole App on a story
// whose card draws a view with a stylesheet. While the manuscript autosaves the card (its stylesheet changed too) or
// the settings page edits the story's pack, the covered reader asks for neither `/api/card` nor `/api/nodes`; closing
// back to the reader asks for each exactly once, and the new stylesheet is in effect (stage-sync.ts). The start is a
// reload on the Writing page, drawn as the App mounts; last, a history window the view declares under the reader is there
// on the way back.
import { render } from "@solidjs/web"
import { CardId, ProductId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { App } from "../src/App.tsx"
import { updateComposition } from "../src/composition.ts"
import { t } from "../src/i18n.ts"
import { boot, close, editCard, open, openPreviewEditor, openStory } from "../src/pages.ts"
import { openPromptTree } from "../src/prompt-tree-state.ts"
import { openSettings } from "../src/settings-navigation.ts"
import { log } from "../src/turn-state.ts"
import { page } from "../src/tab-state.ts"
import { registry } from "../src/atom.ts"
import { saveCard, wholeCard } from "../src/wire.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const network = globalThis.fetch.bind(globalThis)
const reads: string[] = []
const writes: string[] = []
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname
  const method = init?.method ?? "GET"
  ;(method === "GET" ? reads : writes).push(path)
  return network(input, init)
})

function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why)
}
const send = async (path: string, method: string, body: unknown, story?: StoryId) => {
  const res = await network("/api" + path, {
    method,
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(story !== undefined && { headers: { "x-tavern-story": String(story) } }),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${await res.text()}`)
  return res
}
const CARD = `id: stage_sync
title: 渡口
fiction:
  - id: shore
    text: 江边的渡口。
greetings:
  - text: 雾散了。
lore: []
guard: []
views:
  - id: hud
    label: 渡口栏
    residency: latest
    css: ".hud { color: rgb(10, 20, 30); }"
    html: '<div class="hud">潮</div>'
`
const hudFrame = () => document.querySelector<HTMLIFrameElement>('.frontend-sandbox[data-view-id="hud"] iframe')
const hudHasColor = (rgb: string) => Boolean(hudFrame()?.srcdoc.includes(rgb))
const count = (since: number) => {
  const after = reads.slice(since)
  return { card: after.filter((p) => p === "/api/card").length, nodes: after.filter((p) => p === "/api/nodes").length }
}

const run = async () => {
  await send("/cards", "POST", CARD)
  await send("/packs/tide", "PUT", {
    name: "潮声",
    names: { place: "渡口" },
    entries: [{ id: "voice", title: "Voice", text: "写{{place}}。", activation: "always" }],
  })
  const listing = (await (await send("/stories", "POST", { card: "stage_sync" })).json()) as { current: StoryId }
  const story = listing.current
  await send(`/stories/${story}`, "PATCH", { pack: "tide" })
  await (await send("/", "POST", { kind: "greet" }, story)).text() // the opening, a static root: no model asked

  // A reload on a page whose code loads apart: the App's first frame has the page already, no blank stage before it.
  localStorage.setItem(
    "tabs",
    JSON.stringify({ tabs: [{ story, card: "stage_sync", page: "writing", under: [] }], active: 0 }),
  )
  const entries = performance.getEntriesByType.bind(performance)
  performance.getEntriesByType = (type) =>
    type === "navigation" ? [{ type: "reload" } as PerformanceNavigationTiming] : entries(type)
  await boot()
  render(() => <App />, document.getElementById("root")!)
  check(registry.get(page) === "writing", `the reload is back on its page: ${JSON.stringify(registry.get(page))}`)
  check(document.querySelector(".wpage"), "the page is drawn as the App mounts")
  await quiet()
  await openStory(story)
  check(
    await until(
      () => registry.get(page) === "reader" && registry.get(log).nodes.size === 1 && hudHasColor("rgb(10, 20, 30)"),
    ),
    `the reader shows the story and its view (${JSON.stringify(registry.get(page))}, ${registry.get(log).nodes.size})`,
  )
  check(hudHasColor("rgb(10, 20, 30)"), "the view wears its stylesheet")

  // The manuscript: an edit autosaves, then the card is saved whole with a new stylesheet; the reader under it sleeps.
  updateComposition({ text: "船家，等一等" }) // typed since the view's last snapshot
  await quiet()
  const atManuscript = reads.length
  await editCard(CardId.make("stage_sync"))
  check(await until(() => registry.get(page) === "manuscript"), "the manuscript opens")
  await quiet()
  const titleField = () =>
    [...document.querySelectorAll<HTMLInputElement>("input, textarea")].find(
      (f) => f.getClientRects().length && f.getAttribute("aria-label") === t("workshop.name"),
    )
  check(await until(titleField), "the manuscript's title field")
  const title = titleField()!
  const saved = writes.length
  title.focus()
  title.value = "雾渡"
  title.dispatchEvent(new InputEvent("input", { bubbles: true }))
  check(
    await until(() => writes.slice(saved).includes("/api/cards/stage_sync/whole"), 5000),
    "the manuscript autosaves",
  )
  await quiet()
  const whole = await wholeCard("stage_sync")
  const views = whole.card.views!.map((v) => (v.id === "hud" ? { ...v, css: ".hud { color: rgb(40, 50, 60); }" } : v))
  await saveCard({ ...whole.card, views }, whole.rev)
  await quiet()
  check(
    JSON.stringify(count(atManuscript)) === JSON.stringify({ card: 0, nodes: 0 }),
    `no stage read while the manuscript covers it: ${JSON.stringify(count(atManuscript))}`,
  )
  const back = reads.length
  close()
  check(await until(() => registry.get(page) === "reader"), "close returns to the reader")
  await quiet()
  check(
    JSON.stringify(count(back)) === JSON.stringify({ card: 1, nodes: 1 }),
    `one card read and one nodes read on the way back: ${JSON.stringify(count(back))}`,
  )
  check(await until(() => hudHasColor("rgb(40, 50, 60)")), "the new stylesheet is in effect")
  check(hudFrame()!.srcdoc.includes("船家，等一等"), "the new document starts from the line in the box as it stands")

  // The settings page edits the story's pack (a name the timeline reads); the reader under it sleeps.
  const atSettings = reads.length
  const frameBefore = hudFrame()
  openSettings("packs", "tide")
  await quiet()
  const placeField = () =>
    [...document.querySelectorAll<HTMLInputElement>('input[aria-label="place"]')].find((f) => f.getClientRects().length)
  check(await until(placeField), "the pack's name field")
  const field = placeField()!
  const packSaved = writes.length
  field.value = "江心"
  field.dispatchEvent(new Event("change", { bubbles: true }))
  check(await until(() => writes.slice(packSaved).includes("/api/packs/tide")), "the pack is saved")
  await quiet()
  check(
    JSON.stringify(count(atSettings)) === JSON.stringify({ card: 0, nodes: 0 }),
    `no stage read while the settings cover it: ${JSON.stringify(count(atSettings))}`,
  )
  const fromSettings = reads.length
  close()
  check(await until(() => registry.get(page) === "reader"), "close returns to the reader from the settings")
  await quiet()
  check(
    JSON.stringify(count(fromSettings)) === JSON.stringify({ card: 1, nodes: 1 }),
    `one card read and one nodes read back from the settings: ${JSON.stringify(count(fromSettings))}`,
  )
  check(
    Boolean(frameBefore && hudFrame() === frameBefore),
    "the mounted view keeps its iframe instance across a card read that left it unchanged",
  )

  // A view's document is written from more than its markup: a history window declared under the reader is there on the
  // way back.
  check(!hudFrame()!.srcdoc.includes('"history":['), "the view reads no history yet")
  await editCard(CardId.make("stage_sync"))
  check(await until(() => registry.get(page) === "manuscript"), "the manuscript opens again")
  await quiet()
  const again = await wholeCard("stage_sync")
  await saveCard({ ...again.card, views: again.card.views!.map((v) => ({ ...v, history: "all" as const })) }, again.rev)
  await quiet()
  close()
  check(await until(() => registry.get(page) === "reader"), "close returns to the reader once more")
  check(await until(() => hudFrame()?.srcdoc.includes('"history":[')), "the view has the history it now declares")

  // From the Writing page into the manuscript on a card's own output, and back to that page with the edit on it.
  const bare = await wholeCard("stage_sync")
  const tide = { id: ProductId.make("tide"), label: "潮声", text: "写一段潮声。", on: false }
  await saveCard({ ...bare.card, theaters: [tide] }, bare.rev)
  open("writing")
  const output = () => document.querySelector<HTMLElement>(".wprod-row .edit-product")
  check(await until(() => output()?.textContent.includes("潮声")), "the Writing page lists the card's output")
  output()!.click()
  await quiet()
  document.querySelector<HTMLElement>('[role="dialog"] .modal-foot button')!.click()
  check(
    await until(
      () =>
        registry.get(page) === "manuscript" &&
        document.activeElement?.matches('.workshop-page [data-pack-item="tide"]') &&
        !document.querySelector('[role="dialog"]'),
    ),
    `the output has the focus in its card's manuscript: ${document.activeElement?.outerHTML.slice(0, 160)}`,
  )
  await quiet()
  check(document.activeElement?.getAttribute("data-pack-item") === "tide", "and keeps it once the page is at rest")
  ;(document.activeElement as HTMLElement).click()
  await quiet()
  const prompt = document.querySelector<HTMLTextAreaElement>("#product-prompt")!
  prompt.value = "写一段退潮。"
  prompt.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  document.querySelector<HTMLElement>('[role="dialog"] button[type="submit"]')!.click()
  await quiet()
  document.querySelector<HTMLElement>(".workshop-page > header button")!.click()
  check(
    await until(() => registry.get(page) === "writing" && output()?.textContent.includes("写一段退潮。")),
    "Back returns to the Writing page, which reads the edit",
  )

  // The same card's manuscript already under the page left, its outputs filtered to none: the way back still lands.
  const id = CardId.make("stage_sync")
  const landed = () =>
    registry.get(page) === "manuscript" &&
    document.activeElement?.matches('.workshop-page [data-pack-item="tide"]') === true
  const hideOutput = async () => {
    const filter = [...document.querySelectorAll<HTMLElement>(".workshop-page .workbench-filter-btn")].at(-1)!
    filter.click()
    await quiet()
    check(!document.querySelector('.workshop-page [data-pack-item="tide"]'), "the filter hides the output")
  }
  await editCard(id, "products", { itemId: "tide" })
  check(await until(landed), "the manuscript opens on the output")
  await hideOutput()
  openPromptTree({ owner: "card", cardId: id })
  check(await until(() => registry.get(page) === "prompt-tree"), "the preview covers the manuscript")
  await quiet()
  await openPreviewEditor(id, "manuscript", "products", "tide")
  check(await until(landed), "the preview's link lands on the output of the card it covers")
  await hideOutput()
  open("writing")
  check(await until(() => registry.get(page) === "writing" && output()), "the Writing page covers the manuscript")
  output()!.click()
  await quiet()
  document.querySelector<HTMLElement>('[role="dialog"] .modal-foot button')!.click()
  check(await until(landed), "the Writing page's link lands on it too")
}

void run()
  .then(
    () => [],
    (e: Error) => [e.stack ?? e.message],
  )
  .then((failures) => network("/__result", { method: "POST", body: JSON.stringify({ failures }) }))
