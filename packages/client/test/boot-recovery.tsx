// Resilient tiered boot & degraded-mode recovery UI in a real browser:
// 1. Core failure suppresses .home-first onboarding and renders localized .home-recovery card; switching language
//    redraws recovery copy immediately; clicking Retry after server recovery loads the library and clears recovery UI.
// 2. Secondary failure loads stories/cards normally while mounting a non-blocking .boot-banner with Retry & Dismiss;
//    switching language redraws banner copy immediately; clicking Retry re-requests only the failed secondary snapshot
//    and clears the banner once it succeeds.
// 3. Clean start against an empty healthy server shows .home-first with no recovery card or degraded banner.
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "../src/atom.ts"
import { bootState, INITIAL_BOOT_STATE, setBootState } from "../src/boot-state.ts"
import { read } from "../src/bridge.ts"
import { Home } from "../src/home.tsx"
import { chooseLocale, t } from "../src/i18n.ts"
import { cards, stories } from "../src/library.ts"
import { boot } from "../src/pages.ts"
import { Shell } from "../src/shell.tsx"
import { page, tabs } from "../src/tab-state.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { makeStoryRow } from "./fixtures.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const requests: string[] = []
const failing = new Set<string>(["/stories"])
let serveCards: unknown[] = []
let serveStories: unknown[] = []

globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url
  const path = url.replace(/^.*\/api/, "")
  requests.push(`${init?.method ?? "GET"} ${path}`)
  if (failing.has(path)) return new Response("unavailable", { status: 503 })
  if (path === "/stories") return Response.json({ current: null, stories: serveStories })
  if (path === "/cards") return Response.json(serveCards)
  if (path === "/locals") return Response.json({})
  if (path === "/appearance") return Response.json({})
  if (path === "/models/names") return Response.json({ version: "", names: {} })
  return Response.json([])
})

const pg = read(page)

fixture.run(
  async () => {
    chooseLocale("zh-CN")
    await boot()

    const dispose = render(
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

    await quiet()

    // 1. Core failure suppresses .home-first onboarding and renders localized .home-recovery card.
    check(document.querySelector(".home-first") === null, "core failure must suppress first-run onboarding shelf")
    const recovery = () => document.querySelector<HTMLElement>(".home-recovery[role='alert']")
    check(recovery() !== null, "core failure renders .home-recovery alert card")
    check(
      recovery()?.querySelector(".home-recovery-title")?.textContent?.trim() === t("boot.failedTitle"),
      "recovery card title renders Chinese copy",
    )

    // Language switch redraws recovery card immediately without reload.
    chooseLocale("en")
    await quiet()
    check(
      recovery()?.querySelector(".home-recovery-title")?.textContent?.trim() === "Unable to reach the server",
      "switching to English redraws recovery card title immediately",
    )
    check(
      recovery()?.querySelector("button")?.textContent?.trim() === "Retry loading library",
      "switching to English redraws recovery retry button immediately",
    )

    // Recover server and click Retry -> loads library and clears recovery card.
    const ferryId = CardId.make("ferry")
    serveCards = [{ id: ferryId, title: "Ferry", origin: { via: "file" } }]
    serveStories = [makeStoryRow({ id: StoryId.make(1), card: ferryId })]
    failing.clear()
    recovery()!.querySelector<HTMLButtonElement>("button")!.click()
    check(
      await until(() => registry.get(bootState).status === "ready" && recovery() === null),
      "clicking Retry after server recovers clears recovery card and transitions to ready",
    )
    await quiet()
    check(document.querySelector(".home-actions") !== null, "normal home actions appear once cards load")

    // 2. Secondary failure (models/names) keeps library usable and shows degraded-mode .boot-banner.
    failing.add("/models/names")
    await boot()
    await quiet()
    const banner = () => document.querySelector<HTMLElement>(".boot-banner[role='alert']")
    check(banner() !== null, "secondary failure renders non-blocking .boot-banner alert")
    check(document.querySelector(".home-actions") !== null, "library actions remain usable in degraded mode")
    check(
      banner()?.querySelector(".boot-banner-text")?.textContent?.trim() ===
        "Some workspace settings failed to load. Your stories and cards are still available.",
      "degraded banner shows English copy",
    )

    // Language switch redraws degraded banner immediately.
    chooseLocale("zh-CN")
    await quiet()
    check(
      banner()?.querySelector(".boot-banner-text")?.textContent?.trim() === t("boot.degradedBody"),
      "switching to Chinese redraws degraded banner copy immediately",
    )

    // Retry on degraded banner re-requests only /models/names and clears the banner.
    const beforeRetry = requests.length
    failing.clear()
    banner()!.querySelector<HTMLButtonElement>("button.btn")!.click()
    check(
      await until(() => registry.get(bootState).status === "ready" && banner() === null),
      "clicking Retry on degraded banner clears it once failed secondary snapshot succeeds",
    )
    const retried = requests.slice(beforeRetry)
    check(
      retried.length === 1 && retried[0] === "GET /models/names",
      `degraded retry should request only failed secondary snapshot (got ${retried.join(", ")})`,
    )

    // 3. Clean start against empty healthy server shows normal .home-first onboarding with no error UI.
    serveCards = []
    serveStories = []
    registry.set(cards, [])
    registry.set(stories, null)
    registry.set(tabs, { list: [{ id: 0, story: null, card: null, chat: null, page: "home", under: [] }], active: 0 })
    setBootState(INITIAL_BOOT_STATE)
    await boot()
    await quiet()
    check(document.querySelector(".home-first") !== null, "empty healthy server shows normal first-run onboarding")
    check(recovery() === null && banner() === null, "empty healthy server shows no recovery card or degraded banner")

    dispose()
  },
  { endpoint: "/", snapshot: () => requests },
)
