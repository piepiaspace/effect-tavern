import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import { t } from "../src/i18n.ts"
import { log, registry } from "../src/store.ts"
import { Timeline } from "../src/timeline.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { timelineNode } from "./fixtures.ts"
import "../src/app.css"

runBrowserFixture(
  ({ check }) => {
    registry.set(log, L.of({ nodes: [timelineNode(1, null, "正文")], head: NodeId.make(1) }))
    flush() // a write shows after Solid's flush, and the Timeline's body reads the log under an owner, where get does not flush
    render(() => <Timeline />, document.getElementById("root")!)
    flush()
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
  },
  { diagnostics: false },
)
