// Every page the app has, opened once in the whole App over a real library (test/ui.ts): the list is the app's own
// (stage-sync.ts `PAGE_TIER`, the settings' sections, the workshop's and the card page's tabs), so a page added there is
// opened here the day it is written, under the gate every fixture runs under (test/diagnostics.ts). A page that needs a
// subject to stand on says in `ways` how it is reached; one that takes an id does not compile without.
import "../src/theme.ts"
import { render } from "@solidjs/web"
import { CardId, ModelId, ProviderId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { App } from "../src/App.tsx"
import { builtinRoles, roleName } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { openCalls, sendFirst } from "../src/chat-pages.ts"
import { held, running } from "../src/chat-state.ts"
import { agents, cards } from "../src/library.ts"
import {
  boot,
  CARD_TABS,
  editCard,
  open,
  openStory,
  requestCardTab,
  showCard,
  toHome,
  WORKSHOP_TABS,
} from "../src/pages.ts"
import { openPromptTree } from "../src/prompt-tree-state.ts"
import { req } from "../src/route.ts"
import { t } from "../src/i18n.ts"
import { wide } from "../src/viewport.ts"
import { openSettings, SECTION_GROUPS } from "../src/settings-navigation.ts"
import { openDrawer } from "../src/shell.tsx"
import { kindOf, PAGE_TIER, type PageKind } from "../src/stage-sync.ts"
import { page, type Page } from "../src/tab-state.ts"
import { log } from "../src/turn-state.ts"
import { strayCorners } from "./corners.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { missized, offAxis, offGrid, overflown, overreach, pointerCursors, ragged, underfilled } from "./reach.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

const FERRY = CardId.make("ferry")
const visited: string[] = []

runBrowserFixture(
  async ({ check, post }) => {
    const send = async (path: string, body: BodyInit, story?: StoryId) => {
      const res = await post("/api" + path, {
        method: "POST",
        body,
        ...(story !== undefined && { headers: { "x-tavern-story": String(story) } }),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`${path}: ${text}`)
      return text
    }
    await send("/cards", await (await post("/__fixture/ferry.zip")).arrayBuffer())
    const { current: story } = JSON.parse(await send("/stories", JSON.stringify({ card: FERRY }))) as {
      current: StoryId
    }
    await send("/", JSON.stringify({ kind: "greet" }), story)
    await send("/", JSON.stringify({ kind: "advance", input: { text: "上船。" } }), story)

    globalThis.fetch = tracked(post)
    await req("PUT /personas/:id", { params: { id: "tour" }, payload: { name: "船客", text: "渡河。" } })
    await req("PUT /hats/:id", {
      params: { id: "tour" },
      payload: { name: "渡口", narrate: { head: [{ role: "system", text: "继续。" }] } },
    })
    await req("PUT /packs/:id", { params: { id: "tour" }, payload: { name: "渡口" } })
    await req("PUT /decision/providers/:id", {
      params: { id: "tour-dec" },
      payload: {
        name: "OpenRouter",
        enabled: true,
        format: "openrouter",
        models: [ModelId.make("cloudflare/clef-flash")],
      },
    })
    await req("PUT /decision/active", {
      payload: { provider: ProviderId.make("tour-dec"), model: ModelId.make("cloudflare/clef-flash") },
    })
    await boot()
    render(() => <App />, document.getElementById("root")!)
    touch()
    await quiet()

    const chat = async () => {
      if (registry.get(held) !== null) return
      await sendFirst({ text: "你好" })
      await until(() => registry.get(held)?.log.head != null && !registry.get(running))
    }
    type Ways = Record<Exclude<PageKind, Page>, () => unknown> & Partial<Record<PageKind, () => unknown>>
    const ways: Ways = {
      home: toHome,
      reader: () => {},
      settings: () => openSettings(),
      chat,
      calls: async () => {
        await chat()
        openCalls(registry.get(held)!.log.head!)
      },
      inspect: () => open({ inspect: registry.get(log).head! }),
      manuscript: () => editCard(FERRY),
      "prompt-tree": () => openPromptTree({ owner: "play", cardId: FERRY, storyId: story }),
    }
    const activeInTree = (el: Element): boolean => {
      if (el.closest("[inert], [hidden], [aria-hidden='true']")) return false
      const style = getComputedStyle(el)
      return style.display !== "none" && style.visibility !== "hidden"
    }
    /** `root`: a sheet over the page, measured by itself. */
    const measure = (name: string, root: ParentNode = document) => {
      for (const corner of strayCorners(root)) check(false, `${name} nests a corner off its container's: ${corner}`)
      for (const key of overreach(root)) check(false, `${name} has a key reaching onto another: ${key}`)
      for (const row of ragged(root)) check(false, `${name} has a ragged row: ${row}`)
      for (const field of missized(root)) check(false, `${name} has a field off its size: ${field}`)
      for (const key of pointerCursors(root)) check(false, `${name} has a hand cursor: ${key}`)
      for (const block of offAxis(root)) check(false, `${name} leaves its title's line: ${block}`)
      for (const block of underfilled(root)) check(false, `${name} leaves its panel unfilled: ${block}`)
      for (const key of offGrid(root)) check(false, `${name} has a switch off its grid: ${key}`)
      for (const box of overflown(root)) check(false, `${name} is more than one screen: ${box}`)
      if (root === document) {
        const mains = [...document.querySelectorAll("main")].filter(activeInTree)
        check(mains.length === 1, `${name} exposes exactly one active <main>, got ${mains.length}`)
        check(document.querySelectorAll("main main").length === 0, `${name} has no nested <main>`)
        for (const landmark of [...document.querySelectorAll("nav, aside")].filter(activeInTree)) {
          const labelled =
            Boolean(landmark.getAttribute("aria-label")?.trim()) ||
            Boolean(landmark.getAttribute("aria-labelledby")?.trim())
          check(labelled, `${name} has an unnamed <${landmark.tagName.toLowerCase()}> (${landmark.className})`)
        }
        const headings = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter(
          (el) => activeInTree(el) && !el.closest(".prose"),
        )
        const h1s = headings.filter((el) => el.tagName === "H1")
        check(
          h1s.length === 1,
          `${name} exposes exactly one active <h1>, got ${h1s.length}: ${h1s.map((h) => h.textContent?.trim()).join(", ")}`,
        )
        let prev = 0
        for (const h of headings) {
          const level = Number(h.tagName[1])
          if (prev > 0 && level > prev + 1)
            check(false, `${name} skips heading level from h${prev} to h${level}: "${h.textContent?.trim()}"`)
          prev = level
        }
      }
    }
    const visit = async (kind: PageKind, name: string, go: () => unknown) => {
      await openStory(story)
      await go()
      check(
        await until(() => kindOf(registry.get(page)) === kind),
        `${name} opens, not ${JSON.stringify(registry.get(page))}`,
      )
      await quiet()
      measure(name)
      visited.push(name)
    }
    for (const kind of Object.keys(PAGE_TIER) as PageKind[]) {
      await visit(kind, kind, ways[kind] ?? (() => open(kind as Extract<Page, string>)))
      if (kind === "settings" && !wide())
        check(!!document.querySelector('.settings[data-pane="nav"]'), "settings index")
    }
    for (const section of SECTION_GROUPS.flat())
      await visit("settings", `settings/${section}`, () => openSettings(section))
    const { DECISION } = await import("../src/providers.tsx")
    const { PACK_TABS } = await import("../src/packs.tsx")
    await visit("settings", "settings/providers/decision", () => openSettings("providers", DECISION))
    check(
      document.querySelector<HTMLInputElement>(".settings .detail-header input")?.value === "OpenRouter",
      "decision provider editor",
    )
    await visit("settings", "settings/personas/detail", () => openSettings("personas", "tour"))
    check(!!document.querySelector(".settings .detail-header input"), "persona name")
    await visit("settings", "settings/templates/detail", () => openSettings("templates", "tour"))
    check(!!document.querySelector(".settings .msg-capsule"), "template message")
    for (const role of builtinRoles(registry.get(agents))) {
      await visit("settings", `settings/agents/${role.definition.id}`, () => openSettings("agents", role.definition.id))
      check(document.querySelector(".settings .detail-header h2")?.textContent === roleName(role), "the role's page")
    }
    for (const [tab, key] of PACK_TABS) {
      await visit("settings", `settings/packs/${tab}`, () => openSettings("packs", "tour", { tab }))
      check(document.querySelector('.pack-tabs [aria-selected="true"]')?.textContent === t(key), `pack tab ${tab}`)
    }
    for (const tab of WORKSHOP_TABS) await visit("manuscript", `manuscript/${tab}`, () => editCard(FERRY, tab))
    for (const tab of CARD_TABS)
      await visit("card", `card/${tab}`, () => {
        requestCardTab(tab)
        open("card")
      })
    // the flow on the card's desk: a stage declared brings the heading's way back and a closed offstage holds dream, and
    // neither moves a row or takes the page past its screen
    {
      const name = "manuscript/flow"
      await visit("manuscript", name, () => editCard(FERRY))
      const key = (label: string) =>
        document.querySelector<HTMLButtonElement>(`.stage-card [aria-label="${t("policy.title")} · ${label}"]`)
      const press = async (label: string) => {
        key(label)?.click()
        await quiet()
      }
      const boxes = () =>
        JSON.stringify(
          [...document.querySelectorAll(".policy-group, .policy-stage .switch")].map((el) =>
            el.getBoundingClientRect(),
          ),
        )
      const stood = boxes()
      check(document.querySelectorAll(".policy-stage .switch").length === 7, `${name} has its seven switches`)
      check(!key(t("policy.reset")), `${name} starts with nothing declared`)
      await press(t("policy.offstage"))
      check(key(t("policy.reset")) && key(t("policy.dream"))?.disabled, `${name} says offstage is closed`)
      check(boxes() === stood, `${name} moves as a stage is declared: ${stood} to ${boxes()}`)
      measure(`${name}, declared`)
      await press(t("policy.reset"))
      check(!key(t("policy.reset")) && boxes() === stood, `${name} is as it was once restored`)
    }
    // Skip link: first focusable control in the shell, moves focus to the active <main> on stage routes and Settings
    await openStory(story)
    await quiet()
    {
      const skip = document.querySelector<HTMLAnchorElement>("a.skip-link")
      const firstFocusable = document.querySelector<HTMLElement>(
        '#root a[href], #root button:not(:disabled), #root input:not(:disabled), #root [tabindex]:not([tabindex="-1"])',
      )
      check(skip !== null && firstFocusable === skip, "skip link is the first focusable element")
      skip?.click()
      check(
        document.activeElement === document.getElementById("main-content"),
        "skip link focuses #main-content on reader",
      )
      openSettings()
      check(await until(() => registry.get(page) === "settings"), "settings opens for skip link check")
      await quiet()
      skip?.click()
      check(
        document.activeElement === document.getElementById("settings-main"),
        "skip link focuses #settings-main on settings",
      )
      await openStory(story)
      await quiet()
    }
    // the sidebar's card: a title that is only read, and four tiles two by two, the last the way into the workshop
    if (!wide()) {
      document.querySelector<HTMLButtonElement>(`.strip button[aria-label="${t("side.navigation")}"]`)!.click()
      await until(() => document.querySelector(".drawer .workspace-tools"))
      await quiet()
    }
    const side = document.querySelector<HTMLElement>(wide() ? "aside.side" : ".drawer")!
    const cardhead = side.querySelector(".cardhead")
    check(
      cardhead?.tagName === "H2" && !cardhead.closest("button") && !cardhead.querySelector("button"),
      "the sidebar's card title is an h2 heading and no button",
    )
    const tiles = [...side.querySelectorAll<HTMLButtonElement>(".workspace-tools > button.tile.row")]
    const boxes = tiles.map((tile) => tile.getBoundingClientRect())
    const near = (a: number, b: number) => Math.abs(a - b) <= 1
    const square =
      boxes.length === 4 &&
      boxes.every((box) => near(box.width, boxes[0].width) && near(box.height, boxes[0].height)) &&
      [0, 2].every((i) => near(boxes[i].top, boxes[i + 1].top) && boxes[i].right < boxes[i + 1].left) &&
      [0, 1].every((i) => near(boxes[i].left, boxes[i + 2].left) && boxes[i].bottom < boxes[i + 2].top)
    check(square, `the sidebar's tiles stand two by two: ${JSON.stringify(boxes)}`)
    for (const tile of tiles) check(tile.scrollWidth <= tile.clientWidth, `a tile holds its words: ${tile.textContent}`)
    const door = tiles.find((tile) => tile.querySelector(".lbl")?.textContent === t("side.cardWorkshop"))
    check(door && !door.disabled && !door.hasAttribute("aria-current"), "the workshop's tile is open from a story")
    door?.click()
    check(await until(() => registry.get(page) === "manuscript"), "and opens the card in the workshop")
    await quiet()
    if (wide()) check(door?.getAttribute("aria-current") === "page", "where the tile says it is current")
    else check(await until(() => !document.querySelector(".drawer")), "closing the drawer behind it")

    // The ways about, by the keys alone: no page is a place to be stuck in, and the sidebar stands where the stage does.
    const at = () => kindOf(registry.get(page))
    const sidebar = () => document.querySelector<HTMLElement>(wide() ? "aside.side .sidebar" : ".drawer .sidebar")
    const layer = () => sidebar()?.dataset.layer
    const call = async () => {
      if (!wide() && !sidebar()) {
        openDrawer()
        await until(() => sidebar())
        await quiet()
      }
      return sidebar()!
    }
    const press = async (what: string, find: (side: HTMLElement) => HTMLElement | null | undefined) => {
      const key = find(await call())
      check(key, `the sidebar has ${what}`)
      key?.click()
      await quiet()
    }
    const lands = async (kind: PageKind, how: string) =>
      check(await until(() => at() === kind && (wide() || !sidebar())), `${how} is ${kind}, not ${at()}`)
    const tile = (label: string) => (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLElement>(".workspace-tools > button")].find(
        (b) => b.querySelector(".lbl")?.textContent === label,
      )
    const up = (el: HTMLElement) => el.querySelector<HTMLElement>(".back-shelf")
    const onShelf = (el: HTMLElement) =>
      [...el.querySelectorAll<HTMLElement>(".shelf-item")].find((b) => b.textContent?.includes(shelfName()))
    const shelfName = () => registry.get(cards).find((c) => c.id === FERRY)!.title
    /** Home from wherever the tab is: one level up beside the stage, two over it, where the first leaves it alone. */
    const goHome = async (from: string) => {
      await press("a way up", up)
      if (!wide()) {
        check(layer() === "shelf" && at() !== "home", `the drawer's shelf leaves ${from} under it (${at()})`)
        check(up(sidebar()!)?.textContent === t("home.tab"), "and home is the next level up")
        await press("a way home", up)
      }
      await lands("home", `up from ${from}`)
      const side = await call()
      check(layer() === "shelf" && !up(side), `home's sidebar is its shelf, with nothing above: ${layer()}`)
      if (!wide()) await press("a close key", named(t("common.close")))
      await lands("home", "the sidebar put away")
    }
    const named = (label: string) => (el: HTMLElement) => el.querySelector<HTMLElement>(`button[aria-label="${label}"]`)
    const pageBack = (label: string) =>
      document.querySelector<HTMLElement>(
        `.stage-card header button[aria-label="${label}"], .title > button[aria-label="${label}"]`,
      )
    const TOOLS = [
      [t("side.promptTree"), "prompt-tree"],
      [t("side.cardWorkshop"), "manuscript"],
    ] as const
    await openStory(story)
    for (const [label, kind] of TOOLS) {
      await press(label, tile(label))
      await lands(kind, label)
      await quiet()
      const lit = tile(label)(await call())
      check(lit?.getAttribute("aria-current") === "page", `${label} is lit on its own page`)
      await press(label, tile(label))
      await lands("reader", `${label} again`)
    }
    // one after another they are peers: a single Back is the story
    for (const [label, kind] of TOOLS) {
      await press(label, tile(label))
      await lands(kind, label)
    }
    check(pageBack(t("common.backToStory")), "after both, Back is the story's")
    pageBack(t("common.backToStory"))?.click()
    await lands("reader", "Back")
    // the play sheet is over the page, whichever it is opened from: no place of its own, and nothing left under it
    const playing = () => document.querySelector<HTMLElement>(wide() ? ".side-drawer .play" : ".sheet.fit .play")
    const play = async (over: PageKind, name: string) => {
      await press(name, tile(t("side.writing")))
      check(await until(playing), `${name} opens the play sheet`)
      await quiet()
      check(at() === over, `over ${over}, not ${at()}`)
      const box = playing()!.closest<HTMLElement>(".side-drawer, .sheet")!
      measure(name, box)
      visited.push(name)
      box.querySelector<HTMLElement>(`button[aria-label="${t("common.close")}"]`)?.click()
      check(await until(() => !playing()), `${name} is put away`)
      await quiet()
      if (sidebar() && !wide()) await press("a close key", named(t("common.close")))
      await until(() => wide() || !sidebar())
      await quiet()
    }
    await play("reader", "play/reader")
    await goHome("the reader")
    for (const [label, kind] of TOOLS) {
      await press("the card", onShelf)
      await lands("reader", "the card on the shelf")
      await press(label, tile(label))
      await lands(kind, label)
      await goHome(label)
    }
    // the free-chat space, and a card's page with no story under it
    await press("the free chat", (el) => el.querySelector<HTMLElement>(".chat-entry"))
    await lands("chat", "the free chat")
    check(layer() === (wide() ? "chat" : undefined), `its space stands beside it: ${layer()}`)
    await goHome("the free chat")
    await showCard(FERRY)
    await quiet()
    await play("card", "play/card")
    pageBack(t("common.backToHome"))?.click()
    await lands("home", "Back from a card's page with no story")
    // an edit saves itself, and says so by nothing: no part of the page moves from the edit to the shelf holding it
    await visit("manuscript", "manuscript/autosave", () => editCard(FERRY))
    const parts = [".workshop-page > header", ".workshop-end", ".wtabs", ".policy-scope"]
    const places = () =>
      JSON.stringify(parts.map((part) => document.querySelector(part)?.getBoundingClientRect().toJSON() as unknown))
    const [stood, moved] = [places(), new Set<string>()]
    let watching = true
    const watch = () => {
      if (places() !== stood) moved.add(places())
      if (watching) requestAnimationFrame(watch)
    }
    watch()
    const title = document.querySelector<HTMLTextAreaElement>(".workshop-title")!
    title.value += "夜"
    title.dispatchEvent(new InputEvent("input", { bubbles: true }))
    const shelved = async () => (await req("GET /cards")).some((c) => c.title === title.value)
    check(await until(shelved), "the edit saves itself")
    await quiet()
    watching = false
    check(moved.size === 0, `an autosave moves the page: ${stood} to ${[...moved].join(", ")}`)
  },
  { snapshot: () => visited },
)
