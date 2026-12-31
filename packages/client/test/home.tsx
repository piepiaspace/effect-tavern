import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// Home page in a real browser (#209, #352): finalized rosette-04 emblem, empty-shelf onboarding until a card exists,
// compact story resume / card open action above quieter import & workshop controls when cards exist,
// shared free-chat composer, mobile surfaces Workshop & Manage cards on the home stage instead of inside the drawer,
// per-tab drafts stay isolated across home tabs and survive switching away and back, desktop "+" auto-focuses the
// composer, the composer's Send waits for a line (what a line opens is test/chat.tsx's), and a player's card whose id
// is `_free-chat` shows in the Workshop and Settings -> Cards like any other.
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { read } from "../src/bridge.ts"
import { Cards } from "../src/cards.tsx"
import { Home } from "../src/home.tsx"
import { chooseLocale, t } from "../src/i18n.ts"
import { toHome } from "../src/pages.ts"
import { Shell } from "../src/shell.tsx"
import { activeOf, page, tabs } from "../src/tab-state.ts"
import { cards, stories } from "../src/library.ts"
import type { CardRow as ShelfCard, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { registry } from "../src/atom.ts"
import { add, select } from "../src/tabs.ts"
import { Workshop } from "../src/workshop-shelf.tsx"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const requests: string[] = []

const mockCardView = (id: string, title: string) => ({
  id,
  title,
  greetings: [],
  lore: [],
  facets: { lore: 0, openings: 0, state: false },
})

globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const path = url.replace(/^.*\/api/, "")
  const method = init?.method ?? "GET"
  requests.push(`${method} ${path}`)
  if (url.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  if (method === "PUT" && /^\/stories\/\d+$/.test(path)) {
    const id = StoryId.make(Number(path.split("/").pop()))
    const rows = registry.get(stories)?.stories ?? []
    return Response.json({ current: id, stories: rows })
  }
  if (path === "/nodes") return Response.json({ head: null, nodes: [] })
  if (path === "/card" || path.startsWith("/cards/")) {
    const id = path.startsWith("/cards/") ? decodeURIComponent(path.slice("/cards/".length)) : "_free-chat"
    const row = registry.get(cards).find((c) => c.id === id)
    return Response.json(mockCardView(id, row?.title ?? id))
  }
  return Response.json([])
})

const pg = read(page)
const disposeShell = render(
  () => (
    <div style={{ position: "relative", height: "100vh" }}>
      <Shell>
        <Show when={pg() === "home"}>
          <Home />
        </Show>
      </Shell>
    </div>
  ),
  document.getElementById("root")!,
)

fixture.run(
  async () => {
    await quiet()

    // 1. Default noir-vinyl-cosmos interactive figure, figure switcher, empty-shelf onboarding visible, auto-focused on desktop.
    const emblem = () => document.querySelector<SVGSVGElement>(".home-emblem")
    check(
      emblem()?.getAttribute("data-brand") === "noir-vinyl-cosmos" &&
        emblem()?.querySelector("#nvc-platter") !== null &&
        emblem()?.querySelector("#nvc-tonearm") !== null,
      "interactive noir-vinyl-cosmos figure should render with platter and tonearm assemblies",
    )
    const nextFig = document.querySelector<HTMLButtonElement>(".home-nav-next")
    const prevFig = document.querySelector<HTMLButtonElement>(".home-nav-prev")
    check(nextFig !== null && prevFig !== null, "figure switcher buttons should render on desktop")
    if (nextFig && prevFig) {
      nextFig.click()
      check(
        await until(() => emblem()?.getAttribute("data-brand") === "noir-celestial-mobile"),
        "clicking next figure lazily loads and switches to noir-celestial-mobile",
      )
      prevFig.click()
      check(
        await until(() => emblem()?.getAttribute("data-brand") === "noir-vinyl-cosmos"),
        "clicking prev figure switches back to noir-vinyl-cosmos",
      )
    }
    // the stage leaves touch strokes alone so swipe navigation never collides with the mechanism; tapping the
    // telemetry index pill steps cleanly to the next figure without touch drag gestures
    const stage = document.querySelector<HTMLElement>(".home-mech-stage")
    check(
      stage !== null && stage.dataset["swipe"] === undefined,
      "the mechanism's stage does not capture horizontal touch swipes",
    )
    const indexBtn = document.querySelector<HTMLButtonElement>(".home-mech-index")
    check(indexBtn !== null, "telemetry index renders as a clean step button")
    if (indexBtn && prevFig) {
      indexBtn.click()
      check(
        await until(() => emblem()?.getAttribute("data-brand") === "noir-celestial-mobile"),
        "tapping telemetry index steps to noir-celestial-mobile",
      )
      prevFig.click()
      check(
        await until(() => emblem()?.getAttribute("data-brand") === "noir-vinyl-cosmos"),
        "clicking prev figure switches back to noir-vinyl-cosmos",
      )
    }
    const soundToggle = document.querySelector<HTMLButtonElement>(".home-mech-sound")
    check(soundToggle !== null, "mechanical sound toggle should render")
    const toggle = document.querySelector<HTMLButtonElement>(".home-mech-toggle:not(.home-mech-sound)")
    check(toggle !== null, "motion pause/play toggle should render")
    if (soundToggle && toggle) {
      const beforeSound = soundToggle.getAttribute("aria-label")
      soundToggle.click()
      await quiet()
      check(soundToggle.getAttribute("aria-label") !== beforeSound, "sound toggle should flip between enable and mute")
      const beforeMotion = toggle.getAttribute("aria-label")
      toggle.click()
      await quiet()
      check(toggle.getAttribute("aria-label") !== beforeMotion, "motion toggle should flip between pause and play")
      // Returning from a background tab while paused must keep motion paused
      document.dispatchEvent(new Event("visibilitychange"))
      await quiet()
      check(
        document.querySelector(".home-mech")?.getAttribute("data-paused") === "true",
        "visibilitychange while paused keeps mechanism paused",
      )
      toggle.click()
      soundToggle.click()
      await quiet()
    }
    check(document.querySelector(".home-first") !== null, "empty-shelf onboarding should render when shelf is empty")
    check(document.querySelector(".home-resume") === null, "resume control stays hidden when shelf is empty")
    const box = () => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea")!
    check(document.activeElement === box(), "home composer should auto-focus on desktop entry")

    // 2. Mobile drawer omits Workshop & Manage cards while Home surfaces them once a card exists.
    document.querySelector<HTMLButtonElement>(`.strip button[aria-label="${t("side.navigation")}"]`)!.click()
    check(
      await until(() => document.querySelector(".drawer .sidebar") !== null),
      "mobile strip button opens Shell's sidebar drawer",
    )
    check(
      document.querySelector(`.drawer .side-top-end button[aria-label="${t("side.workshop")}"]`) === null,
      "mobile drawer should not show workshop button in its top bar",
    )
    check(
      document.querySelector(`.drawer .side-top-end button[aria-label="${t("cards.importFile")}"]`) !== null,
      "mobile drawer shelf header exposes direct card import button",
    )
    document.querySelector<HTMLButtonElement>(`.drawer button[aria-label="${t("common.close")}"]`)!.click()
    await until(() => document.querySelector(".drawer") === null)

    // 3. Per-tab draft isolation: typing on Home Tab A does not leak into a new "+" Home Tab B, and switching back
    // to Tab A restores its draft (and focuses the composer).
    const tabA = activeOf(registry.get(tabs)).id
    box().value = "第一页草稿"
    box().dispatchEvent(new Event("input", { bubbles: true }))
    await quiet()
    await add()
    await quiet()
    check(box().value === "", "new home tab starts with an empty composer")
    check(document.activeElement === box(), "new home tab auto-focuses the composer")
    await select(tabA)
    await quiet()
    check(box().value === "第一页草稿", "switching back to home tab A restores its draft")

    // 4. Empty-shelf onboarding hides once a card exists, whatever its id; with zero stories, Home renders a primary
    // control for the first installed card above quieter Import card and Card workshop actions.
    const named: ShelfCard = { id: CardId.make("_free-chat"), title: "旧角色卡", origin: { via: "file" } }
    const askedBeforeShelf = requests.length
    registry.set(cards, [named])
    registry.set(stories, { current: null, stories: [] })
    await quiet()
    check(requests.length === askedBeforeShelf, "populating shelf & stories on Home issues no extra server requests")
    check(document.querySelector(".home-first") === null, "onboarding hides once a card exists")
    const resumeBtn = () => document.querySelector<HTMLButtonElement>(".home-actions .home-resume")
    check(
      resumeBtn() !== null &&
        resumeBtn()!.textContent?.includes("旧角色卡") === true &&
        resumeBtn()!.textContent?.includes(t("home.startStory")) === true &&
        resumeBtn()!.getAttribute("aria-label") === t("home.openCardAria", { card: "旧角色卡" }),
      "with installed cards and zero stories, Home renders primary card-open control",
    )
    const homeSecondary = [...document.querySelectorAll<HTMLButtonElement>(".home-actions .home-secondary button")].map(
      (b) => b.textContent?.trim(),
    )
    check(
      homeSecondary.includes(t("side.workshop")) && homeSecondary.includes(t("cards.importFile")),
      `home actions should expose import-card and workshop as secondary controls (got [${homeSecondary.join(", ")}])`,
    )
    ;[...document.querySelectorAll<HTMLButtonElement>(".home-actions button")]
      .find((b) => b.textContent?.trim() === t("cards.importFile"))!
      .click()
    check(
      await until(() => document.querySelector(".import-card") !== null),
      "tapping Import card on Home opens the shared import dialog directly",
    )
    await quiet()
    const modalEl = document.querySelector<HTMLElement>(".modal")!
    const modalRect = modalEl.getBoundingClientRect()
    const closeBtn = modalEl.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.close")}"]`)!
    const closeRect = closeBtn.getBoundingClientRect()
    const linkInputBox = modalEl
      .querySelector<HTMLElement>("#card-link")!
      .closest(".input-box")!
      .getBoundingClientRect()
    const importSubmitBox = [...modalEl.querySelectorAll<HTMLButtonElement>("button")]
      .find((b) => b.textContent?.trim() === t("common.import"))!
      .getBoundingClientRect()
    check(
      modalEl.dataset.presentation === "sheet" &&
        Math.abs(modalRect.bottom - innerHeight) < 2 &&
        Math.abs(modalRect.left + modalRect.right - innerWidth) < 2 &&
        modalRect.width >= 300 &&
        modalRect.width <= 400,
      `ImportCardDialog outside .settings stands as a sheet on the window's foot: ${JSON.stringify(modalRect)} in ${innerWidth}px`,
    )
    check(
      closeRect.width <= 32 && closeRect.height <= 32,
      `ImportCardDialog close button uses compact .icon.sm size: ${closeRect.width}x${closeRect.height}`,
    )
    check(
      Math.abs(linkInputBox.top - importSubmitBox.top) < 8 && importSubmitBox.left >= linkInputBox.right,
      `ImportCardDialog link row lays out horizontally: input=${JSON.stringify(linkInputBox)} btn=${JSON.stringify(importSubmitBox)}`,
    )
    closeBtn.click()
    await until(() => document.querySelector(".import-card") === null)

    // 4b. Clicking the primary card-open control calls browse() and opens that card's page.
    resumeBtn()!.click()
    check(
      await until(() => registry.get(page) === "card" && activeOf(registry.get(tabs)).card === named.id),
      "clicking primary control with zero stories opens the first installed card via browse",
    )
    await toHome()
    await quiet()

    // 4c. With stories present, Home selects the most recently updated story via latestOf, shows card title, story
    // title (or untitled fallback), running indicator when isRunning is true, reacts to locale switches, and opens the
    // latest story via openStory on click.
    const emptyChoices = { pack: null, persona: { kind: "none" } as const, names: {}, palette: {}, products: {} }
    const olderStory: StoryRow = {
      kind: "story",
      id: StoryId.make(11),
      card: named.id,
      title: "旧故事",
      starred: false,
      choices: emptyChoices,
      turns: 2,
      updated: 1000,
      busy: null,
      contentRevision: 0,
      last: null,
    }
    const latestStory: StoryRow = {
      kind: "story",
      id: StoryId.make(22),
      card: named.id,
      title: "月夜渡船",
      starred: false,
      choices: emptyChoices,
      turns: 4,
      updated: 5000,
      busy: "narrate",
      contentRevision: 0,
      last: null,
    }
    registry.set(stories, { current: null, stories: [olderStory, latestStory] })
    await quiet()
    check(
      resumeBtn() !== null &&
        resumeBtn()!.textContent?.includes("月夜渡船") === true &&
        resumeBtn()!.textContent?.includes("旧角色卡") === true &&
        resumeBtn()!.querySelector(".busy-dot") !== null,
      "resume control selects the most recently updated story, shows card & story titles, and displays running dot",
    )
    // Untitled fallback + language switch reactivity (card title stays untranslated)
    registry.set(stories, { current: null, stories: [{ ...latestStory, title: null, busy: null }] })
    await quiet()
    check(resumeBtn()!.querySelector(".busy-dot") === null, "running dot hides when story is not running")
    chooseLocale("en")
    await quiet()
    check(
      resumeBtn()!.textContent?.includes("Untitled") === true &&
        resumeBtn()!.textContent?.includes("Continue") === true &&
        resumeBtn()!.textContent?.includes("旧角色卡") === true &&
        resumeBtn()!.getAttribute("aria-label") === "Continue Untitled (旧角色卡)",
      "switching to English updates Home chrome copy immediately while keeping card title untranslated",
    )
    chooseLocale("zh-CN")
    await quiet()
    check(
      resumeBtn()!.textContent?.includes("新故事") === true &&
        resumeBtn()!.textContent?.includes("继续") === true &&
        resumeBtn()!.textContent?.includes("旧角色卡") === true &&
        resumeBtn()!.getAttribute("aria-label") === "继续「新故事」（旧角色卡）",
      "switching to Simplified Chinese updates Home chrome copy immediately while keeping card title untranslated",
    )
    // Clicking resume opens the latest story via openStory
    registry.set(stories, { current: null, stories: [olderStory, { ...latestStory, busy: null }] })
    await quiet()
    resumeBtn()!.click()
    check(
      await until(
        () =>
          requests.includes(`PUT /stories/${latestStory.id}`) &&
          activeOf(registry.get(tabs)).story === latestStory.id &&
          registry.get(page) === "reader",
      ),
      "clicking resume control opens the latest story via openStory",
    )
    await toHome()
    chooseLocale("system")
    registry.set(stories, { current: null, stories: [] })
    await quiet()

    // 5. Send waits for a line: an empty box sends nothing, by the key or ⌘↵ (a line sent is test/chat.tsx's).
    registry.set(cards, [])
    box().value = ""
    box().dispatchEvent(new Event("input", { bubbles: true }))
    await quiet()
    const send = document.querySelector<HTMLButtonElement>(".chat-composer .send")
    check(send?.disabled === true, "home's Send waits for a line")
    const asked = requests.length
    for (const mod of [{ metaKey: true }, { ctrlKey: true }])
      box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...mod }))
    await quiet()
    check(
      registry.get(page) === "home" && requests.length === asked,
      `an empty line stays home and asks nothing (got ${requests.slice(asked).join(", ")})`,
    )
    disposeShell()

    // 6. Workshop & Settings -> Cards list a card whose id is `_free-chat` like any other.
    const disposeRest = render(
      () => (
        <div style={{ position: "relative", height: "100vh" }}>
          <Workshop />
          <Cards picked={undefined} onPick={() => {}} onBack={() => {}} />
        </div>
      ),
      document.getElementById("root")!,
    )
    await quiet()
    check(document.querySelector(".workshop-none") !== null, "workshop with an empty shelf shows its empty state")
    check(
      document.querySelector(".cards-detail .empty")?.textContent?.trim() === t("cards.empty"),
      "settings cards with an empty shelf shows its empty state",
    )
    registry.set(cards, [named])
    await quiet()
    check(
      [...document.querySelectorAll(".workshop-card .title")].map((el) => el.textContent?.trim()).join(",") ===
        "旧角色卡",
      "workshop lists the card whose id is _free-chat",
    )
    check(
      [...document.querySelectorAll(".cards-detail .card-name")].map((el) => el.textContent?.trim()).join(",") ===
        "旧角色卡",
      "settings cards lists the card whose id is _free-chat",
    )
    disposeRest()
  },
  { endpoint: "/", snapshot: () => requests },
)
