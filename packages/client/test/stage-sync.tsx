// The stage's reads over the real server (test/ui.ts mounts tavern() on an in-memory library): the whole App on a story
// whose card draws a view with a stylesheet. While the manuscript autosaves the card (its stylesheet changed too) or
// the settings page edits the story's pack, the covered reader asks for neither `/api/card` nor `/api/nodes`; closing
// back to the reader asks for each exactly once, and the new stylesheet is in effect (stage-sync.ts).
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { CardId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { App } from "../src/App.tsx"
import { t } from "../src/i18n.ts"
import { boot, close, editCard, openStory } from "../src/pages.ts"
import { openSettings } from "../src/settings-navigation.ts"
import { log, page, registry } from "../src/store.ts"
import { saveCard, wholeCard } from "../src/wire.ts"
import { defects, quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const bridge = installDiagnosticsBridge()
bridge.begin()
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
rules: { fields: [], actions: [] }
lore: []
guard: []
views:
  - id: hud
    label: 渡口栏
    residency: latest
    css: ".hud { color: rgb(10, 20, 30); }"
    html: '<div class="hud">潮</div>'
`
const hudShell = () => [...document.querySelectorAll<HTMLElement>(".view-shell")].find((h) => h.dataset.view === "hud")
const hudColor = () => {
  const hud = hudShell()?.shadowRoot?.querySelector<HTMLElement>(".hud")
  return hud ? getComputedStyle(hud).color : null
}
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

  await boot()
  render(() => <App />, document.getElementById("root")!)
  await quiet()
  await openStory(story)
  check(
    await until(() => registry.get(page) === "reader" && registry.get(log).nodes.size === 1 && hudColor()),
    `the reader shows the story and its view (${JSON.stringify(registry.get(page))}, ${registry.get(log).nodes.size}, ${hudColor()})`,
  )
  check(hudColor() === "rgb(10, 20, 30)", `the view wears its stylesheet: ${hudColor()}`)

  // The manuscript: an edit autosaves, then the card is saved whole with a new stylesheet; the reader under it sleeps.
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
  check(await until(() => hudColor() === "rgb(40, 50, 60)"), `the new stylesheet is in effect: ${hudColor()}`)

  // The settings page edits the story's pack (a name the timeline reads); the reader under it sleeps.
  const atSettings = reads.length
  const shellBefore = hudShell()
  const rootBefore = shellBefore?.shadowRoot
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
    rootBefore && hudShell() === shellBefore && hudShell()?.shadowRoot === rootBefore,
    "the mounted view keeps its shell and shadow root across a card read that left it unchanged",
  )

  const diagnostics = defects(bridge.end().diagnostics)
  check(diagnostics.length === 0, `Solid diagnostics: ${JSON.stringify(diagnostics)}`)
}

void run()
  .then(
    () => [],
    (e: Error) => [e.stack ?? e.message],
  )
  .then((failures) => network("/__result", { method: "POST", body: JSON.stringify({ failures }) }))
