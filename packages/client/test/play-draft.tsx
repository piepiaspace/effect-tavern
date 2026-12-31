// A card played before it has a story, over the real server (test/ui.ts mounts tavern() on an in-memory library): on the
// card's page the play sheet sets the persona, the pack with its palette and output, and the narrator, and the opening
// is read in their names. Until Begin nothing is written and no story exists, another card keeps its own start, and the
// prompt preview is cut from the same choices. Begin makes one story of them, and the card's next one starts afresh. In
// the story the command palette then moves the narrator to another model, for that story alone.
import { CardId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { App } from "../src/App.tsx"
import { registry } from "../src/atom.ts"
import { t } from "../src/i18n.ts"
import { boot, close, showCard } from "../src/pages.ts"
import { page } from "../src/tab-state.ts"
import { log } from "../src/turn-state.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture
const network = globalThis.fetch.bind(globalThis)
const agent = createAgent()

const SHORE = CardId.make("shore")
const HILL = CardId.make("hill")
const cardOf = (id: string, title: string) => `id: ${id}
title: ${title}
fiction:
  - id: place
    text: 江边的渡口。
greetings:
  - text: "{{user}}到了{{place}}。"
names:
  place: 渡口
lore: []
guard: []
`
const sent: { readonly route: string; readonly body: unknown }[] = []
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname.replace(/^\/api/, "")
  const method = init?.method ?? "GET"
  if (method !== "GET")
    sent.push({ route: `${method} ${path}`, body: typeof init?.body === "string" ? JSON.parse(init.body) : null })
  return network(input, init)
})
const send = async (path: string, method: string, body?: unknown) => {
  const res = await network("/api" + path, {
    method,
    ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${await res.text()}`)
  return res
}
const onServer = async () => ((await (await send("/stories", "GET")).json()) as { stories: StoryRow[] }).stories
const roles = async () => (await send("/agents", "GET")).text()

const sheet = () => document.querySelector<HTMLElement>(".side-drawer .play")
const opening = () => document.querySelector<HTMLElement>(".opening .wscroll")?.textContent?.trim()
const openSheet = async () => {
  document.querySelector<HTMLElement>(`.title-actions button[aria-label="${t("side.writing")}"]`)?.click()
  check(await until(sheet), "the card's page opens the play sheet")
  await quiet()
}
const closeSheet = async () => {
  document.querySelector<HTMLElement>(`.side-drawer button[aria-label="${t("common.close")}"]`)?.click()
  await until(() => !sheet())
  await quiet()
}
const set = async (ref: string, value: string) => {
  const res = await agent.act({ steps: [{ ref, action: "setValue", args: [value] }] })
  check(res.ok, `${ref} takes ${value}: ${res.error?.message}`)
  await quiet()
}

const DRAFTED = "阿青到了雾港。"
const choices = {
  persona: { kind: "persona", id: "scout" },
  pack: "harbour",
  palette: { perspective: "far" },
  products: { "harbour:letters": "off" },
  narrator: { model: { provider: "relay", model: "m-one" } },
}
const sorted = (value: object) => JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
const drafted = (body: unknown) => {
  const asked = (body as { choices?: object } | null)?.choices
  return asked !== undefined && sorted(asked) === sorted(choices)
}

const run = async () => {
  await send("/cards", "POST", cardOf("shore", "渡口"))
  await send("/cards", "POST", cardOf("hill", "山门"))
  await send("/personas/keeper", "PUT", { name: "老周", text: "摆渡人。" }) // the first is what a new story wears
  await send("/personas/scout", "PUT", { name: "阿青", text: "信差。" })
  await send("/providers/relay", "PUT", {
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "https://relay.invalid/v1" } },
    models: [{ id: "m-one" }, { id: "m-two" }],
  })
  await send("/packs/harbour", "PUT", {
    name: "雾港笔法",
    names: { place: "雾港" },
    entries: [
      { id: "near", title: "近景", text: "只写近处。", tag: "perspective", activation: "always" },
      { id: "far", title: "远景", text: "只写远处。", tag: "perspective", enabled: false, activation: "always" },
    ],
    theaters: [{ id: "letters", label: "来信", text: "写一封信。" }],
  })
  const before = await roles()
  await boot()
  render(() => <App />, document.getElementById("root")!)
  await showCard(SHORE)
  check(await until(opening), "the card's page reads its opening")
  await quiet()
  const plain = opening()
  check(plain === "老周到了渡口。", `on the card's own names: ${plain}`)

  // everything chosen on the page is a draft: nothing is written, and the page reads it at once
  await openSheet()
  document.querySelector<HTMLElement>(".play-persona")?.click()
  const scout = () =>
    [...document.querySelectorAll<HTMLElement>('.picker [role="option"]')].find((el) =>
      el.textContent?.includes("阿青"),
    )
  await until(scout)
  await quiet()
  scout()?.click()
  await until(() => !document.querySelector(".picker"))
  await quiet()
  await set(t("settings.packs"), "雾港笔法")
  document.querySelectorAll<HTMLElement>(".play .sw-rail button")[1]?.click()
  await quiet()
  await set("来信", "off")
  await set(t("play.model"), "m-one")
  await closeSheet()
  check(opening() === DRAFTED, `the opening is read as it would begin: ${opening()}`)
  check(!sent.length, `nothing is written before Begin: ${sent.map((s) => s.route).join(", ")}`)

  // the preview is cut from the same choices, and makes no story either
  await openSheet()
  document.querySelector<HTMLElement>(".side-drawer .drawer-foot button")?.click()
  check(await until(() => registry.get(page) === "prompt-tree"), "the sheet leads to the prompt")
  const cut = () => document.querySelector(".pipeline")?.textContent ?? ""
  check(await until(() => cut().includes("只写远处。")), "which holds the wording picked")
  check(!cut().includes("只写近处。"), "and not the other")
  await quiet()
  const previews = sent.filter((s) => s.route === "POST /preview")
  check(previews.length > 0 && previews.every((s) => drafted(s.body)), `on the draft: ${JSON.stringify(previews)}`)
  close()
  await until(() => registry.get(page) === "card")
  await quiet()

  // another card has a start of its own
  await showCard(HILL)
  await until(() => opening() === plain)
  check(opening() === plain, `another card is not touched by it: ${opening()}`)
  await showCard(SHORE)
  await until(() => opening() === DRAFTED)
  check(opening() === DRAFTED, `and the first keeps its draft meanwhile: ${opening()}`)
  check(!(await onServer()).length, `no story was made by any of it: ${(await onServer()).length}`)
  await quiet()

  // Begin: one story, on those choices
  document.querySelector<HTMLElement>("button.begin")?.click()
  check(
    await until(() => registry.get(page) === "reader" && registry.get(log).nodes.size === 1),
    `Begin lands in the reader: ${JSON.stringify(registry.get(page))}`,
  )
  await quiet()
  const made = sent.filter((s) => s.route === "POST /stories")
  check(made.length === 1 && drafted(made[0].body), `one story is asked for, with the draft: ${JSON.stringify(made)}`)
  const [story, ...rest] = await onServer()
  check(!rest.length && story?.card === SHORE, `one story is there: ${rest.length + 1}`)
  const own = story.choices
  check(
    own.pack === "harbour" &&
      own.palette.perspective === "far" &&
      own.products["harbour:letters"] === "off" &&
      own.narrator?.model?.model === "m-one" &&
      own.persona.kind === "persona",
    `it plays on them: ${JSON.stringify(own)}`,
  )
  const told = document.querySelector(".panel .reader-flow > section")?.textContent
  check(told?.includes(DRAFTED), `its opening is told in them: ${told}`)

  // the narrator moved from the command palette: this story's, not the role's
  await agent.act({ steps: [{ ref: t("command.open"), action: "press" }] })
  await quiet()
  const field = document.querySelector<HTMLInputElement>(".cmd-input")!
  const items = () => [...document.querySelectorAll<HTMLElement>(".cmd-item")]
  const row = () => items().find((el) => el.textContent?.includes("m-two"))
  field.focus()
  field.value = "m-two"
  field.dispatchEvent(new Event("input", { bubbles: true }))
  check(
    await until(row),
    `the palette offers the model: ${items()
      .map((el) => el.textContent)
      .join(", ")}`,
  )
  await quiet()
  row()?.click()
  await until(() => sent.some((s) => s.route === `PATCH /stories/${story.id}`))
  await quiet()
  const model = async (id: StoryId) => (await onServer()).find((s) => s.id === id)?.choices.narrator?.model?.model
  check((await model(story.id)) === "m-two", `the story takes it: ${await model(story.id)}`)
  check((await roles()) === before, "and every role is as it was")

  // the card's next story starts afresh
  await showCard(SHORE)
  await until(() => opening() === plain)
  check(opening() === plain, `the draft went with the story it began: ${opening()}`)
  await quiet()
  document.querySelector<HTMLElement>("button.begin")?.click()
  await until(() => registry.get(page) === "reader")
  await quiet()
  const next = (await onServer()).find((s) => s.id !== story.id)
  check(
    next && next.choices.pack !== "harbour" && next.choices.narrator === undefined,
    `the second story has nothing of the first: ${JSON.stringify(next?.choices)}`,
  )
  check((await model(story.id)) === "m-two", "nor does it change the first")
  const shared = sent.filter((s) => !/^(POST (\/preview|\/stories)?|(PUT|PATCH) \/stories\/\d+)$/.test(s.route))
  check(!shared.length, `nothing shared was written: ${shared.map((s) => s.route).join(", ")}`)
}

fixture.run(run, { endpoint: "/__result" })
