import { render } from "@solidjs/web"
import { createSignal, flush, Show } from "solid-js"
import { RootBoundary, StageBoundary } from "../src/error-boundary.tsx"
import { InvocationMenu } from "../src/invocation-menu.tsx"
import { wireErrorText } from "../src/request-view.tsx"
import { chooseLocale, locale, t } from "../src/i18n.ts"
import { Shell } from "../src/shell.tsx"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

let failContext = true
globalThis.fetch = tracked(async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url.includes("/context")) {
    if (failContext) {
      return new Response(JSON.stringify({ message: "RAW_SECRET_CONTEXT_BOOM" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    }
    return Response.json({ playerCatalog: [] })
  }
  if (url.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})

const root = document.getElementById("root")!

fixture.run(async () => {
  const prevLocale = locale()
  try {
    chooseLocale("en")

    // 1. StageBoundary inside Shell isolates stage crashes while Shell navigation stays interactive.
    let shouldCrashStage = true
    const BrokenStage = () => {
      if (shouldCrashStage) throw new Error("RAW_STAGE_BOOM")
      return <div class="stage-ok">Stage recovered</div>
    }
    const disposeStage = render(
      () => (
        <div style={{ position: "relative", height: "100vh", display: "flex", "flex-direction": "column" }}>
          <Shell>
            <StageBoundary>
              <BrokenStage />
            </StageBoundary>
          </Shell>
        </div>
      ),
      root,
    )
    flush()
    await quiet()

    const stageAlert = () => root.querySelector<HTMLElement>('.stage-fallback [role="alert"]')
    check(stageAlert() !== null, "stage boundary renders alert inside Shell")
    check(
      stageAlert()?.textContent?.includes(t("app.stageCrash")) === true &&
        !stageAlert()?.textContent?.includes("RAW_STAGE_BOOM"),
      "stage fallback shows localized copy and never leaks raw exception text",
    )
    // Shell controls remain mounted and interactive
    const shellControls = root.querySelectorAll<HTMLButtonElement>(".shell-top button, .sidebar button, .strip button")
    check(shellControls.length > 0, "Shell navigation controls remain mounted during stage crash")

    // Locale switch updates visible stage error immediately
    chooseLocale("zh-CN")
    flush()
    check(
      stageAlert()?.textContent?.includes(t("app.stageCrash")) === true,
      "stage fallback redraws immediately on locale switch",
    )

    // Retry remounts the stage
    shouldCrashStage = false
    const stageRetry = stageAlert()?.querySelector<HTMLButtonElement>("button")
    check(stageRetry?.textContent?.trim() === t("common.retry"), "stage Retry button has localized label")
    stageRetry?.click()
    flush()
    await quiet()
    check(root.querySelector(".stage-ok") !== null, "clicking stage Retry remounts the stage")
    check(stageAlert() === null, "stage fallback clears after recovery")
    disposeStage()

    // 2. RootBoundary catches top-level render crashes with localized Retry and Reload buttons.
    chooseLocale("en")
    let shouldCrashRoot = true
    let reloaded = 0
    const BrokenRoot = () => {
      if (shouldCrashRoot) throw new Error("RAW_ROOT_BOOM")
      return <div class="root-ok">Root recovered</div>
    }
    const disposeRoot = render(
      () => (
        <RootBoundary reload={() => reloaded++}>
          <BrokenRoot />
        </RootBoundary>
      ),
      root,
    )
    flush()
    await quiet()

    const rootAlert = () => root.querySelector<HTMLElement>('.root-fallback [role="alert"]')
    check(rootAlert() !== null, "root boundary renders alert on top-level crash")
    check(
      rootAlert()?.textContent?.includes(t("app.crashTitle")) === true &&
        rootAlert()?.textContent?.includes(t("app.crashHint")) === true &&
        !rootAlert()?.textContent?.includes("RAW_ROOT_BOOM"),
      "root fallback shows localized copy and never leaks raw exception text",
    )
    const rootButtons = [...(rootAlert()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
    const buttonNames = rootButtons.map((b) => b.textContent?.trim() ?? "")
    check(
      buttonNames.length === 2 &&
        buttonNames[0] === t("common.retry") &&
        buttonNames[1] === t("common.reload") &&
        new Set(buttonNames).size === 2,
      `root fallback exposes unique Retry and Reload buttons, got ${JSON.stringify(buttonNames)}`,
    )

    // Locale switch updates root fallback immediately
    chooseLocale("zh-CN")
    flush()
    check(
      rootAlert()?.textContent?.includes(t("app.crashTitle")) === true &&
        rootButtons[1]?.textContent?.trim() === t("common.reload"),
      "root fallback redraws immediately on locale switch",
    )

    // Reload button invokes reload handler
    rootButtons[1]?.click()
    check(reloaded === 1, "clicking Reload triggers page reload handler")

    // Retry button remounts root content
    shouldCrashRoot = false
    rootButtons[0]?.click()
    flush()
    await quiet()
    check(root.querySelector(".root-ok") !== null, "clicking root Retry remounts the app")
    disposeRoot()

    // 3. InvocationMenu renders errorText(e) reactively and never leaks raw Error.message.
    chooseLocale("en")
    const [showMenu, setShowMenu] = createSignal(true)
    const disposeMenu = render(
      () => (
        <Show when={showMenu()}>
          <InvocationMenu quick={null} insert={() => {}} note={() => {}} upload={() => {}} choose={() => {}} />
        </Show>
      ),
      root,
    )
    flush()
    check(
      await until(() => root.querySelector('.invocation-menu [role="alert"]') !== null),
      "InvocationMenu renders alert on fetchContext rejection",
    )
    const menuAlert = () => root.querySelector<HTMLElement>('.invocation-menu [role="alert"]')
    check(
      menuAlert()?.textContent?.includes(t("common.actionFailed")) === true &&
        !menuAlert()?.textContent?.includes("RAW_SECRET_CONTEXT_BOOM"),
      "InvocationMenu renders localized errorText instead of raw error message",
    )
    chooseLocale("zh-CN")
    flush()
    check(
      menuAlert()?.textContent?.includes(t("common.actionFailed")) === true,
      "InvocationMenu error message updates immediately on locale switch",
    )
    failContext = false
    menuAlert()?.querySelector<HTMLButtonElement>("button")?.click()
    check(await until(() => menuAlert() === null), "InvocationMenu retry clears alert once fetchContext succeeds")
    setShowMenu(false)
    flush()
    disposeMenu()

    // 4. wireErrorText localizes prefill_disallowed and never leaks raw err.message for other codes.
    for (const lang of ["zh-CN", "en"] as const) {
      chooseLocale(lang)
      check(
        wireErrorText({ code: "prefill_disallowed", message: "raw prefill error" }, "text") ===
          t("promptTree.diagPrefillDisallowed"),
        `${lang}: wireErrorText translates prefill_disallowed for text delivery`,
      )
      check(
        wireErrorText({ code: "prefill_disallowed", message: "raw prefill error" }, "tool") ===
          t("promptTree.diagDeliverNoPrefill"),
        `${lang}: wireErrorText translates prefill_disallowed for tool delivery`,
      )
      const fallback = wireErrorText({ code: "unknown_wire_code", message: "RAW_WIRE_STACK" })
      check(
        fallback === t("promptTree.diagWireFailed") && !fallback.includes("RAW_WIRE_STACK"),
        `${lang}: wireErrorText returns localized fallback instead of raw err.message`,
      )
    }

    // 5. StageBoundary overlay (Home) isolates Home crashes over Reader while Shell controls stay usable.
    chooseLocale("en")
    let shouldCrashHome = true
    const BrokenHome = () => {
      if (shouldCrashHome) throw new Error("RAW_HOME_BOOM")
      return <div class="home-ok">Home recovered</div>
    }
    const disposeHome = render(
      () => (
        <div style={{ position: "relative", height: "100vh", display: "flex", "flex-direction": "column" }}>
          <Shell>
            <div class="reader-underneath">Reader underneath</div>
            <StageBoundary overlay>
              <BrokenHome />
            </StageBoundary>
          </Shell>
        </div>
      ),
      root,
    )
    flush()
    await quiet()
    const homeAlert = () => root.querySelector<HTMLElement>('.stage-fallback.overlay [role="alert"]')
    check(homeAlert() !== null, "overlay StageBoundary renders alert over Reader")
    check(
      homeAlert()?.textContent?.includes(t("app.stageCrash")) === true &&
        !homeAlert()?.textContent?.includes("RAW_HOME_BOOM"),
      "overlay StageBoundary shows localized copy without leaking raw exception text",
    )
    shouldCrashHome = false
    homeAlert()?.querySelector<HTMLButtonElement>("button")?.click()
    flush()
    await quiet()
    check(root.querySelector(".home-ok") !== null, "clicking overlay StageBoundary Retry remounts Home")
    disposeHome()
  } finally {
    chooseLocale(prevLocale)
  }
})
