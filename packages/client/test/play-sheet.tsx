// The play sheet over the reader in a real browser (test/ui.ts), over a stand-in server and on both canvases: a drawer
// from the reader's 写作 key on a desktop, a sheet from the strip's names on a phone, with the same choices in both.
// Its head names card and story in full; the narrator's model and template, the persona, the pack, the palette and the
// outputs each write the open story alone and leave the sheet up; another story of the same card, the narrator role,
// the pack and the card stay as they were. A story whose card narrates nothing holds the template only, and a turn that
// runs holds nothing. The persona picker rises over the sheet and returns to it, a system back closes one at a time,
// and every way to a page closes the sheet. Four of a palette group stand abreast, or two over two where their names are
// long, on the sheet's own two edges; each headed part folds to a line of what it holds and is found so again.
import {
  CardId,
  HatId,
  ModelId,
  NodeId,
  PackId,
  PersonaId,
  ProductId,
  ProviderId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import {
  changeChoices,
  defaultStoryChoices,
  type StoryChoices,
  type StoryChoicesDraft,
} from "@effect-tavern/runtime/src/layer.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { NARRATOR } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { mountBack } from "../src/back.ts"
import { card } from "../src/card-view.ts"
import { t } from "../src/i18n.ts"
import { agents, cards, hats, packs, personas, providers, stories, type Pack } from "../src/library.ts"
import { openPlaySheet } from "../src/play-sheet.tsx"
import { Shell } from "../src/shell.tsx"
import { page, tabs, type Tabs } from "../src/tab-state.ts"
import { log, openStreams } from "../src/turn-state.ts"
import { wide } from "../src/viewport.ts"
import { strayCorners } from "./corners.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { makeStoryRow, rolesHost, running, servedCard, timelineNode } from "./fixtures.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const CARD = CardId.make("long-card")
const CARD_TITLE = "雾港旧事：一张名字很长很长的角色卡"
const STORY_TITLE = "第三夜，灯塔下那个没有名字的访客"
const CARD_PERSONA = "灯塔守夜人"
const pairTo = (model: string) => ({ provider: ProviderId.make("p"), model: ModelId.make(model) })
const provider: Provider = {
  id: ProviderId.make("p"),
  name: "Relay",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
  models: [{ id: ModelId.make("m-main") }, { id: ModelId.make("m-narrate") }],
}
const hatList: Hat[] = [
  { id: HatId.make("hat-claude"), name: "Claude 续写", narrate: { tail: [{ role: "assistant", text: "好的，" }] } },
]
const people = [{ id: PersonaId.make("persona-a"), name: "阿青", text: "港口的信差" }]
const asset: Card = {
  id: CARD,
  title: CARD_TITLE,
  persona: { name: CARD_PERSONA },
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  theaters: [{ id: ProductId.make("aside"), label: "旁白", text: "A side scene." }],
}
const harbour: Pack = {
  id: PackId.make("harbour"),
  name: "雾港笔法",
  entries: [
    { id: "near", title: "近景", text: "Near.", tag: "perspective", activation: "always" },
    { id: "far", title: "远景", text: "Far.", tag: "perspective", enabled: false, activation: "always" },
  ],
  theaters: [{ id: ProductId.make("letters"), label: "来信", text: "A letter." }],
}
const plain: Pack = { id: PackId.make("plain"), name: "白描" }
const views = ["第一人称", "第二人称", "第三人称", "自由叙事"]
const four = (id: string, name: string, titles: readonly string[]): Pack => ({
  id: PackId.make(id),
  name,
  entries: titles.map((title, i) => ({
    id: `v${i}`,
    title,
    text: title,
    tag: "perspective",
    enabled: i === 2,
    activation: "always",
  })),
})
const abreast = four("abreast", "四种视角", views)
const paired = four(
  "paired",
  "四种长视角",
  views.map((title) => `${title}·贴着人物慢慢讲述`),
)
const shelf = [harbour, plain, abreast, paired]

const row = (id: number, title: string): StoryRow =>
  makeStoryRow({
    id: StoryId.make(id),
    card: CARD,
    title,
    choices: defaultStoryChoices(asset, harbour, null),
    updated: id,
    turns: 1,
  })
let rows = [row(10, STORY_TITLE), row(11, "第一夜")]
const choicesOf = (id: number): StoryChoices => rows.find((r) => r.id === id)!.choices
const viewOf = (id: number) =>
  servedCard(asset, {
    pack: shelf.find((p) => p.id === choicesOf(id).pack),
    choices: choicesOf(id),
    persisted: true,
  })
const readerTabs = (story = 10): Tabs => ({
  list: [{ chat: null, id: 1, story: StoryId.make(story), card: CARD, page: "reader", under: [] }],
  active: 1,
})
const listing = () => ({ current: StoryId.make(10), stories: rows })
const line = { nodes: [timelineNode(1, null, "正文")], head: NodeId.make(1) }
const host = rolesHost({ [NARRATOR]: running(pairTo("m-main"), "narrate") })

registry.set(providers, [provider])
registry.set(hats, hatList)
registry.set(personas, people)
registry.set(packs, shelf)
registry.set(cards, [servedCard(asset)])
registry.set(stories, listing())
registry.set(card, viewOf(10))
registry.set(log, L.of(line))
registry.set(tabs, readerTabs())
registry.set(agents, host.list())

const writes: string[] = []
/** What each story was asked to change, in order. */
const changes: StoryChoicesDraft[] = []
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  const body = typeof init?.body === "string" ? init.body : ""
  if (method !== "GET") writes.push(`${method} ${path}`)
  const role = host.answer(method, path, body)
  if (role) return role
  const story = /^\/stories\/(\d+)$/.exec(path)
  if (method === "PATCH" && story) {
    const change = JSON.parse(body) as StoryChoicesDraft
    changes.push(change)
    const pack = shelf.find((p) => p.id === change.pack)
    rows = rows.map((r) =>
      r.id === Number(story[1]) ? { ...r, choices: changeChoices(r.choices, change, asset, pack) } : r,
    )
    return Response.json({ story: rows.find((r) => r.id === Number(story[1])) })
  }
  if (path === "/card") return Response.json(viewOf(Number(new Headers(init?.headers).get("x-tavern-story") ?? 10)))
  if (path === "/stories") return Response.json(listing())
  // the settings page's own reads when the sheet leads there: what the sheet was showing
  if (path === "/providers") return Response.json([provider])
  if (path === "/hats") return Response.json(hatList)
  if (path === "/packs") return Response.json(shelf)
  if (path === "/personas") return Response.json(people)
  if (path === "/nodes") return Response.json(line)
  if (path === "/turn") return new Response(null, { status: 204 })
  if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})

const agent = createAgent()
render(() => <Shell>{null}</Shell>, document.getElementById("root")!)

const sheet = () => document.querySelector<HTMLElement>(wide() ? ".side-drawer" : ".sheet.fit")
const picker = () => document.querySelector<HTMLElement>(".picker")
/** What opens it: the reader's own key beside the stage, or the names on the phone's strip. */
const key = () =>
  document.querySelector<HTMLButtonElement>(
    wide() ? `.stage-keys button[aria-label="${t("side.writing")}"]` : ".strip button.crumb",
  )
const named = (label: string) =>
  [...(sheet()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label,
  )
const menu = (label: string) => sheet()?.querySelector<HTMLButtonElement>(`.play button.select[aria-label="${label}"]`)
const says = (label: string) => menu(label)?.querySelector(".label")?.textContent?.trim()
const pick = async (label: string, option: string) => {
  const trigger = menu(label)
  trigger?.click()
  const items = () => {
    const list = document.getElementById(trigger?.getAttribute("aria-controls") ?? "")
    return [...(list?.querySelectorAll<HTMLElement>(".item") ?? [])]
  }
  const found = () => items().find((el) => el.textContent?.trim().startsWith(option))
  check(
    await until(found),
    `${label} offers ${option}, among ${items()
      .map((el) => el.textContent)
      .join(", ")}`,
  )
  found()?.click()
  await quiet()
}
/** The next change asked of the open story, and that nothing else was written with it. */
const asks = async (change: StoryChoicesDraft, how: () => unknown, what: string) => {
  const [before, wrote] = [changes.length, writes.length]
  await how()
  await until(() => changes.length > before)
  await quiet()
  check(
    JSON.stringify(changes.slice(before)) === JSON.stringify([change]),
    `${what} asks for ${JSON.stringify(change)}: ${JSON.stringify(changes.slice(before))}`,
  )
  check(writes.slice(wrote).join() === "PATCH /stories/10", `${what} writes the story: ${writes.slice(wrote).join()}`)
  check(sheet()?.hasAttribute("data-open"), `${what} leaves the sheet open`)
}
const acts = async (ref: string, action: string, ...args: unknown[]) => {
  const res = await agent.act({ steps: [{ ref, action, args }] })
  check(res.ok, `${ref} ${action}: ${res.error?.message}`)
}
const opened = async () => {
  key()?.click()
  const up = await until(() => sheet()?.hasAttribute("data-open"))
  await quiet()
  return up
}
const closed = () => until(() => !sheet())
const rail = () => [...(sheet()?.querySelectorAll<HTMLElement>(".sw-rail button") ?? [])]
const lit = () => rail().filter((b) => b.getAttribute("aria-pressed") === "true" || b.hasAttribute("data-pressed"))

const run = async () => {
  await quiet()
  check(key(), "the reader has a key to the sheet")
  check(key()?.getAttribute("aria-haspopup") === "dialog", "which says it opens a dialog")
  if (!wide()) {
    check(
      key()?.getAttribute("aria-label") === t("play.open", { card: CARD_TITLE, story: STORY_TITLE }),
      `the strip's names say what they open: ${key()?.getAttribute("aria-label")}`,
    )
    const [names, ...keys] = [".strip button.crumb", ".strip-start .icon", ".strip-end .icon"].map((at) =>
      document.querySelector(at)?.getBoundingClientRect(),
    )
    check(
      names && keys.every((k) => k && (k.right <= names.left || k.left >= names.right)),
      "long names give way to the keys at either end",
    )
  }

  check(await opened(), "the key opens the sheet")
  const head = sheet()?.querySelector("h2, h3")?.textContent ?? ""
  check(head.includes(CARD_TITLE) && head.includes(STORY_TITLE), `its head carries both names: ${head}`)
  // `closed` is no control: it lists what a folded section holds
  for (const e of agent.snapshot().filter((x) => !x.offPage && x.component !== "closed"))
    check(e.label, `${e.component} ${e.ref} has no name`)
  check(!!named(t("play.allSettings")) === !wide(), "the settings are a way on from the phone alone")

  // the narrator, here alone
  const [model, hat] = [t("play.model"), t("play.hat")]
  check(
    parseFloat(getComputedStyle(menu(model)!).fontSize) < 16,
    `its menus are set in the UI's size, not the prose's: ${getComputedStyle(menu(model)!).fontSize}`,
  )
  check(says(model) === t("play.followHost") && says(hat) === t("play.followHost"), "a new story follows the role")
  await asks({ narrator: { model: pairTo("m-narrate") } }, () => acts(model, "setValue", "m-narrate"), "a model")
  await asks(
    { narrator: { model: pairTo("m-narrate"), hat: HatId.make("hat-claude") } },
    () => pick(hat, "Claude 续写"),
    "a template, beside the model",
  )
  await asks(
    { narrator: { model: pairTo("m-narrate"), hat: null } },
    () => pick(hat, t("settings.noHat")),
    "no template at all",
  )
  check(says(hat) === t("settings.noHat"), `which is not following: ${says(hat)}`)
  await asks({ narrator: { hat: null } }, () => pick(model, t("play.followHost")), "the role's model again")
  await asks({ narrator: null }, () => pick(hat, t("play.followHost")), "and its template")
  check(!host.puts.length, `the narrator role is never written: ${JSON.stringify(host.puts)}`)

  registry.set(card, { ...viewOf(10), pipeline: { narrate: false } })
  await quiet()
  check(menu(hat)?.disabled && !menu(model)?.disabled, "a card that narrates nothing has no use for a template")
  registry.set(card, viewOf(10))
  await quiet()
  check(!menu(hat)?.disabled, "narration back on wakes it")

  // a turn in flight keeps what it began with, so the next one may be chosen already
  registry.set(openStreams, 1)
  await quiet()
  check(!sheet()?.querySelector(".play :disabled"), "a running turn holds none of the choices")
  registry.set(openStreams, 0)
  await quiet()

  // the persona: the card's own, one of the player's, or none
  const persona = t("common.persona")
  check(says(persona) === CARD_PERSONA, `the card's own persona is worn: ${says(persona)}`)
  const option = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('.picker [role="option"]')].find(
      (el) => el.querySelector(".name")?.textContent === name,
    )
  const wear = async (name: string) => {
    menu(persona)?.click()
    check(await until(() => option(name)), `the picker offers ${name}`)
    await quiet()
    check(sheet()?.hasAttribute("data-open"), "the sheet stays under the picker")
    option(name)?.click()
    check(await until(() => !picker()), `${name} closes the picker`)
  }
  await asks({ persona: { kind: "persona", id: people[0].id } }, () => wear("阿青"), "a persona")
  check(says(persona) === "阿青", `the row names the pick: ${says(persona)}`)
  await asks({ persona: { kind: "none" } }, () => wear(t("side.noPersona")), "no persona")
  check(says(persona) === t("side.noPersona"), `and says there is none: ${says(persona)}`)
  await asks({ persona: { kind: "card" } }, () => wear(CARD_PERSONA), "the card's own again")

  // the palette is the pack's: one of a group, or none
  check(rail().length === 2 && lit()[0]?.textContent === "近景", "the palette starts as the pack has it")
  await asks({ palette: { perspective: "far" } }, () => rail()[1].click(), "another of the group")
  check(lit().length === 1 && lit()[0].textContent === "远景", "which is the one lit")
  await asks({ palette: { perspective: null } }, () => rail()[1].click(), "none of the group")
  check(!lit().length, "which lights nothing")
  const kept = rows
  rows = rows.map((r) => (r.id === 10 ? { ...r, choices: { ...r.choices, palette: { perspective: "gone" } } } : r))
  registry.set(stories, listing())
  await quiet()
  check(!lit().length, "a pick the pack has lost lights nothing")
  check(sheet()?.querySelector(".play .tag.warn")?.textContent === t("settings.removed"), "and is told")
  rows = kept
  registry.set(stories, listing())
  await quiet()

  // the outputs: the card's and the pack's
  check(
    !sheet()?.querySelector(`section[aria-label="${t("packs.names")}"]`),
    "cards without custom placeholders show no names section",
  )
  // when choices.names or holes carry a custom key, PlaySheet shows an input for it and commits via PATCH /stories/:id
  const beforeNames = rows
  rows = rows.map((r) => (r.id === 10 ? { ...r, choices: { ...r.choices, names: { rival: "旧敌" } } } : r))
  registry.set(stories, listing())
  await quiet()
  const rivalInput = sheet()?.querySelector<HTMLInputElement>(`input[aria-label="${t("packs.names")} · rival"]`)
  check(rivalInput && rivalInput.value === "旧敌", `custom name input shows saved value: ${rivalInput?.value}`)
  await asks(
    { names: { rival: "林深" } },
    () => {
      if (!rivalInput) return
      rivalInput.focus()
      rivalInput.value = "林深"
      rivalInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
      rivalInput.dispatchEvent(new Event("change", { bubbles: true }))
    },
    "custom name override",
  )
  await asks(
    { names: {} },
    () => {
      const inp = sheet()?.querySelector<HTMLInputElement>(`input[aria-label="${t("packs.names")} · rival"]`)
      if (!inp) return
      inp.focus()
      inp.value = ""
      inp.dispatchEvent(new InputEvent("input", { bubbles: true }))
      inp.dispatchEvent(new Event("change", { bubbles: true }))
    },
    "clearing custom name override",
  )
  rows = beforeNames
  registry.set(stories, listing())
  await quiet()

  await asks({ products: { "card:aside": "manual" } }, () => acts("旁白", "setValue", "manual"), "the card's output")
  await asks({ products: { "harbour:letters": "off" } }, () => acts("来信", "setValue", "off"), "the pack's output")

  // another pack brings its own palette and outputs, and leaves the card's as they were set
  await asks({ pack: plain.id }, () => pick(t("settings.packs"), "白描"), "another pack")
  check(!rail().length, "a pack without a palette shows none")
  const labels = () => [...(sheet()?.querySelectorAll(".play-output > span") ?? [])].map((el) => el.textContent).join()
  check(labels() === "旁白", `only the card's output is left: ${labels()}`)
  check(choicesOf(10).products["card:aside"] === "manual", "as it was set")
  await asks({ pack: null }, () => pick(t("settings.packs"), t("writing.noPack")), "no pack")
  await asks({ pack: harbour.id }, () => pick(t("settings.packs"), "雾港笔法"), "the first pack again")
  check(lit()[0]?.textContent === "近景", "on the palette it starts with")

  // a group fills the line its menus end on: four in one row, or two over two, evenly, and never three over one
  const edges = (el: Element | null | undefined) => {
    const { left, right } = el!.getBoundingClientRect()
    return { left, right }
  }
  const near = (a: number, b: number) => Math.abs(a - b) < 1
  for (const [pack, want] of [
    [abreast, "4"],
    [paired, "2,2"],
  ] as const) {
    await asks({ pack: pack.id }, () => pick(t("settings.packs"), pack.name), pack.name)
    const boxes = rail().map((b) => b.getBoundingClientRect())
    const tops = boxes.map((b) => Math.round(b.top))
    const stood = [...new Set(tops)].map((top) => tops.filter((other) => other === top).length).join()
    check(stood === want, `${pack.name} stands in rows of ${want}: ${stood}`)
    check(
      boxes.every((b) => near(b.width, boxes[0].width)),
      `${pack.name} shares its line evenly: ${boxes.map((b) => b.width).join()}`,
    )
    const [track, label, face] = [
      edges(sheet()?.querySelector(".sw-rail")),
      edges(sheet()?.querySelector(".play-line > span")),
      edges(menu(persona)),
    ]
    check(
      near(track.left, label.left) && near(track.right, face.right),
      `${pack.name} stands on the sheet's two edges: ${JSON.stringify([track, label, face])}`,
    )
    for (const stray of strayCorners(sheet()!)) check(false, `${pack.name}: ${stray}`)
  }
  await asks({ pack: harbour.id }, () => pick(t("settings.packs"), "雾港笔法"), "the first pack once more")

  // every part with a head folds under it to a line of what it holds, writes nothing, and is found so again
  const fold = (title: string) =>
    [...(sheet()?.querySelectorAll<HTMLButtonElement>("button.play-fold-head") ?? [])].find(
      (b) => b.firstElementChild?.textContent === title,
    )
  const summary = (title: string) => fold(title)?.querySelector(".play-fold-summary")?.textContent
  const wrote = writes.length
  const parts: [title: string, holds: string, held: () => unknown][] = [
    [t("agents.narrator"), "m-main", () => menu(model)],
    [t("writing.palette"), "近景", () => rail().length],
    [t("packs.tabProducts"), "旁白 · 来信", () => sheet()?.querySelector(".play-output")],
  ]
  for (const [title, holds, held] of parts) {
    check(fold(title)?.getAttribute("aria-expanded") === "true" && held(), `${title} starts open`)
    check(summary(title) === "", `${title}, open, repeats nothing of what is under it: ${summary(title)}`)
    check(edges(fold(title)).right >= edges(menu(persona)).right, `${title} is pressed on its whole row`)
    fold(title)?.click()
    check(await until(() => !held()), `${title} folds`)
    await quiet()
    check(summary(title) === holds, `${title}, folded, says ${holds}: ${summary(title)}`)
  }
  named(t("common.close"))?.click()
  check(await closed(), "the folded sheet closes")
  await quiet()
  check(await opened(), "and opens again")
  check(
    parts.every(([title, , held]) => fold(title)?.getAttribute("aria-expanded") === "false" && !held()),
    "every part as it was left",
  )
  for (const [title, , held] of parts) {
    fold(title)?.click()
    check(await until(held), `${title} unfolds`)
  }
  await quiet()
  check(writes.length === wrote, `folding writes nothing: ${writes.slice(wrote).join()}`)

  // the other story of the card has its own
  await asks({ palette: { perspective: "far" } }, () => rail()[1].click(), "a palette of this story's own")
  registry.set(card, viewOf(11))
  registry.set(tabs, readerTabs(11))
  await quiet()
  check(sheet()?.querySelector("h2, h3")?.textContent?.includes("第一夜"), "the sheet is the open story's")
  check(lit().length === 1 && lit()[0].textContent === "近景", "the other story keeps its own palette")
  check(
    JSON.stringify(choicesOf(11)) === JSON.stringify(defaultStoryChoices(asset, harbour, null)),
    "nothing it plays on was changed",
  )
  check(
    writes.every((w) => w === "PATCH /stories/10"),
    `nothing shared was written: ${writes.join(", ")}`,
  )
  registry.set(card, viewOf(10))
  registry.set(tabs, readerTabs())
  await quiet()

  // a system back with the picker over the sheet closes the picker alone (back.ts), then the sheet
  const unmountBack = mountBack()
  touch()
  await quiet()
  menu(persona)?.click()
  check(await until(() => picker()), "the picker opens again")
  check(
    await until(() => (history.state as { back?: number } | null)?.back === 2),
    `two layers hold two back entries: ${JSON.stringify(history.state)}`,
  )
  history.back()
  check(await until(() => !picker()), "a back closes the picker")
  await quiet()
  check(sheet()?.hasAttribute("data-open"), "and leaves the sheet open")
  history.back()
  check(await closed(), "a second back closes the sheet")
  await quiet()
  check(registry.get(page) === "reader", `the backs stay in the reader: ${JSON.stringify(registry.get(page))}`)
  unmountBack()

  // every way to a page closes the sheet
  const at = () => JSON.stringify(registry.get(page))
  const ways: [label: string, landed: string][] = [
    [t("play.viewPrompt"), JSON.stringify("prompt-tree")],
    [t("play.viewRecord"), JSON.stringify({ inspect: 1 })],
    [t("writing.managePacks"), JSON.stringify("settings")],
    ...(wide() ? [] : ([[t("play.allSettings"), JSON.stringify("settings")]] as [string, string][])),
  ]
  for (const [label, landed] of ways) {
    check(await opened(), `the sheet opens again before ${label}`)
    named(label)?.click()
    check(await until(() => at() === landed), `${label} opens its page, not ${at()}`)
    check(await closed(), `${label} closes the sheet`)
    registry.set(tabs, readerTabs())
    await quiet()
  }
  openPlaySheet()
  await until(() => sheet()?.hasAttribute("data-open"))
  menu(persona)?.click()
  await until(() => picker())
  await quiet()
  ;[...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((b) => b.textContent?.trim() === t("side.managePersonas"))
    ?.click()
  check(await until(() => at() === JSON.stringify("settings")), `管理人设 opens the settings, not ${at()}`)
  check(await until(() => !picker() && !sheet()), "and closes the picker and the sheet")
}

fixture.run(run, { endpoint: "/", snapshot: () => changes })
