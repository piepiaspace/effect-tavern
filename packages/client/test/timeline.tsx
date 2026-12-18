import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import { t } from "../src/i18n.ts"
import { log } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { Timeline } from "../src/timeline.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { timelineNode } from "./fixtures.ts"
import "../src/app.css"

runBrowserFixture(
  ({ check }) => {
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
    check(Boolean(prevBtn) && Boolean(headBtn) && Boolean(zoomBtn), "floating nav dock renders prev/HEAD/overview")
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
      "clicking HEAD returns selection to HEAD (#4)",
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
    const title = pane.querySelector("h2")!.getBoundingClientRect()
    const action = pane.querySelector(`button[aria-label="${t("timeline.openInReader")}"]`)!.getBoundingClientRect()
    const details = [...pane.querySelectorAll("span")]
      .find((s) => s.textContent === t("timeline.belowN", { n: 0 }))!
      .getBoundingClientRect()
    check(
      Math.min(title.height, action.height, details.height) > 0 && Math.max(title.bottom, action.bottom) <= details.top,
      "the selected node's heading and actions must be visible above its details",
    )

    // Cluster card prioritizes target() and shows →leaf badge when checkout(selected) targets a leaf inside the cluster.
    const pipelineTab = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((tab) =>
      tab.textContent?.includes(t("common.timeline")),
    )
    pipelineTab!.click()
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
    flush()
    const node2Btn = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("timeline.cellLabel", { n: 2, id: 2 })}"]`,
    )
    node2Btn?.click()
    flush()
    const clusterBtn = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("timeline.clusterLabel", { n: 3, k: 2 })}"]`,
    )
    check(
      Boolean(clusterBtn) &&
        Boolean(clusterBtn?.textContent?.includes("#6")) &&
        Boolean(clusterBtn?.textContent?.includes("→leaf")),
      "Cluster card flips to target leaf #6 and shows →leaf badge",
    )
  },
  { diagnostics: false },
)
