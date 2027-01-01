import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import { chooseLocale, t } from "../src/i18n.ts"
import { draft, log } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { Timeline } from "../src/timeline.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { timelineNode } from "./fixtures.ts"
import "../src/app.css"

runBrowserFixture(({ check }) => {
  chooseLocale("zh-CN")
  registry.set(
    log,
    L.of({
      nodes: [
        timelineNode(1, null, "开场正文", "推门入内"),
        timelineNode(2, 1, "旧分支正文", "我仔细观察了一下"),
        timelineNode(3, 1, "延续正文", "我仔细观察了一下"),
        timelineNode(4, 3, "继续深入", "进门一看，果真是不一样"),
      ],
      head: NodeId.make(4),
    }),
  )
  flush() // a write shows after Solid's flush, and the Timeline's body reads the log under an owner, where get does not flush
  render(() => <Timeline />, document.getElementById("root")!)
  flush()

  // Sticky turn rail & floating nav dock exist and step cleanly along the path.
  const rail = document.querySelector<HTMLElement>(".tl-rail")
  check(Boolean(rail) && getComputedStyle(rail!).position === "sticky", "turn rail is sticky on the left")
  const prevBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.prevTurn")}"]`)
  const headBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.jumpHead")}"]`)
  const zoomBtn = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.overview")}"]`)
  check(
    Boolean(prevBtn) &&
      Boolean(headBtn) &&
      Boolean(zoomBtn) &&
      headBtn!.textContent?.trim() === t("timeline.currentBadge"),
    "floating nav dock renders prev/current/overview with localized labels",
  )
  prevBtn!.click()
  flush()
  const activeTickAfterPrev = document.querySelector<HTMLButtonElement>(".tl-tick[data-active]")
  check(activeTickAfterPrev?.textContent?.trim() === "T2", "prevTurn steps from T3 (#4) to T2 (#3)")
  const tick1 = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.jumpTurn", { n: 1 })}"]`)
  tick1!.click()
  flush()
  check(
    document.querySelector<HTMLButtonElement>(".tl-tick[data-active]")?.textContent?.trim() === "T1",
    "clicking T1 in the sticky rail selects turn 1",
  )
  headBtn!.click()
  flush()
  check(
    document.querySelector<HTMLButtonElement>(".tl-tick[data-active]")?.textContent?.trim() === "T3",
    "clicking current button returns selection to HEAD (#4)",
  )
  zoomBtn!.click()
  flush()
  check(
    Boolean(document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.actualSize")}"]`)),
    "overview toggle switches zoom state",
  )

  const nodeTab = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((tab) =>
    tab.textContent?.includes(t("common.node")),
  )
  nodeTab!.click()
  flush()

  const pane = document.querySelector(`section[aria-label="${t("common.node")}"]`)!
  const titleEl = pane.querySelector("h2")!
  check(
    Boolean(titleEl.textContent?.includes(t("timeline.currentBadge"))) && !titleEl.textContent?.includes("HEAD"),
    "selected HEAD node heading renders localized current badge",
  )
  const title = titleEl.getBoundingClientRect()
  const action = pane.querySelector(`button[aria-label="${t("timeline.openInReader")}"]`)!.getBoundingClientRect()
  const details = [...pane.querySelectorAll("span")]
    .find((s) => s.textContent === t("timeline.belowN", { n: 0 }))!
    .getBoundingClientRect()
  check(
    Math.min(title.height, action.height, details.height) > 0 && Math.max(title.bottom, action.bottom) <= details.top,
    "the selected node's heading and actions must be visible above its details",
  )

  // Cluster card prioritizes target() and shows localized target badge when checkout(selected) targets a leaf inside the cluster.
  const pipelineTab = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((tab) =>
    tab.textContent?.includes(t("common.timeline")),
  )
  pipelineTab!.click()
  // Restore actual size before measuring 136px cell fit.
  document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.actualSize")}"]`)?.click()
  registry.set(
    log,
    L.of({
      nodes: [
        timelineNode(1, null, "开场正文", "推门入内"),
        timelineNode(2, 1, "旧分支正文", "我仔细观察了一下"),
        timelineNode(3, 1, "延续正文", "我仔细观察了一下"),
        timelineNode(4, 3, "继续深入", "进门一看，果真是不一样"),
        timelineNode(5, 2, "旧分支尝试一", "再看一眼"),
        timelineNode(6, 2, "旧分支尝试二", "再看一眼"),
      ],
      head: NodeId.make(4),
    }),
  )
  registry.set(draft, {
    parent: null,
    input: { text: "新开端" },
    invocations: [],
  })
  flush()
  const node2Btn = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${t("timeline.cellLabel", { n: 2, id: 2 })}"]`,
  )
  node2Btn?.click()
  flush()

  const assertLocalized = (lang: "zh-CN" | "en") => {
    chooseLocale(lang)
    flush()
    const headCard = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("timeline.cellLabel", { n: 3, id: 4 })}"]`,
    )
    const clusterBtn = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("timeline.clusterLabel", { n: 3, k: 2 })}"]`,
    )
    const draftEl = document.querySelector<HTMLElement>(`[aria-label="${t("timeline.draftLabel")}"]`)
    const dockHead = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.jumpHead")}"]`)
    const dockPrev = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.prevTurn")}"]`)
    const dockNext = document.querySelector<HTMLButtonElement>(`button[aria-label="${t("timeline.nextTurn")}"]`)
    check(
      Boolean(headCard?.textContent?.includes(t("timeline.currentBadge"))) &&
        !headCard?.textContent?.includes("HEAD") &&
        headCard!.scrollWidth <= headCard!.clientWidth + 1,
      `[${lang}] HEAD card renders localized current badge without clipping`,
    )
    check(
      Boolean(clusterBtn) &&
        Boolean(clusterBtn?.textContent?.includes("#6")) &&
        Boolean(clusterBtn?.textContent?.includes(t("timeline.targetBadge"))) &&
        !clusterBtn?.textContent?.includes("→leaf") &&
        clusterBtn!.scrollWidth <= clusterBtn!.clientWidth + 1,
      `[${lang}] Cluster card flips to target leaf #6 and shows localized target badge without clipping`,
    )
    check(
      Boolean(draftEl?.textContent?.includes(t("timeline.draftStart"))) && !draftEl?.textContent?.includes("root"),
      `[${lang}] Root draft cell renders localized start label`,
    )
    check(
      Boolean(dockPrev) &&
        Boolean(dockNext) &&
        Boolean(dockHead) &&
        dockHead!.textContent?.trim() === t("timeline.currentBadge"),
      `[${lang}] Dock buttons and tooltips update immediately on locale switch`,
    )
  }

  assertLocalized("zh-CN")
  assertLocalized("en")

  // Also verify version list current badge in TimelineNodePane across both locales (when HEAD is in a sibling version list).
  registry.set(
    log,
    L.of({
      nodes: [
        timelineNode(1, null, "开场正文", "推门入内"),
        timelineNode(2, 1, "旧分支正文", "我仔细观察了一下"),
        timelineNode(3, 1, "延续正文", "我仔细观察了一下"),
        timelineNode(4, 3, "继续深入", "进门一看，果真是不一样"),
        timelineNode(5, 2, "旧分支尝试一", "再看一眼"),
        timelineNode(6, 2, "旧分支尝试二", "再看一眼"),
      ],
      head: NodeId.make(6),
    }),
  )
  flush()
  const clusterForVersions = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${t("timeline.clusterLabel", { n: 3, k: 2 })}"]`,
  )
  clusterForVersions?.click()
  flush()
  const nodeTab2 = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((tab) =>
    tab.textContent?.includes(t("common.node")),
  )
  nodeTab2?.click()
  flush()
  for (const lang of ["zh-CN", "en"] as const) {
    chooseLocale(lang)
    flush()
    const nodePane = document.querySelector(`section[aria-label="${t("common.node")}"]`)!
    const versionBtn = [...nodePane.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("#6"),
    )
    check(
      Boolean(versionBtn?.textContent?.includes(t("timeline.currentBadge"))) &&
        !versionBtn?.textContent?.includes("HEAD"),
      `[${lang}] Version list renders localized current badge`,
    )
  }

  chooseLocale("zh-CN")
  registry.set(draft, null)
  flush()
})
