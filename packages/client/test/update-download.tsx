// The update dialog over a download as the app reports one (packages/app updater.go): a state every 120 ms or so, a
// small update whole within a few of them, and the time after its last byte in which it is checked and put in place.
import "./stand-in-host.ts"
import type { Host, UpdateState } from "../src/host.ts"
import { render } from "@solidjs/web"
import { t } from "../src/i18n.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, until } from "./settle.ts"
import "../src/app.css"

const MB = 1024 * 1024
let tell: (s: UpdateState) => void = () => {}
let state: UpdateState = {
  status: "available",
  platform: "desktop",
  currentVersion: "0.15.1",
  version: "0.16.0",
  notes: "### 更新\n\n- 应用内更新",
  supportsAutoDownload: true,
  autoCheck: true,
  autoDownload: false,
}
const move = (next: Partial<UpdateState>) => tell((state = { ...state, ...next }))
;(globalThis as { tavernHost?: Host }).tavernHost = {
  ...(globalThis as { tavernHost?: Host }).tavernHost!,
  updater: {
    state: async () => state,
    onState: (l) => ((tell = l), () => {}),
    onOpen: () => () => {},
    check: async () => state,
    download: async () => move({ status: "downloading", downloaded: 0, total: 0 }),
    install: async () => {},
    setPrefs: async () => state,
    openInstallPermissionSettings: async () => {},
  },
}

const frame = () => new Promise<number>((r) => requestAnimationFrame(r))
const seen: string[] = []
runBrowserFixture(
  async ({ check }) => {
    const { UpdateDialog } = await import("../src/update-dialog.tsx")
    const { openUpdateDialog } = await import("../src/updater.ts")
    render(() => <UpdateDialog />, document.getElementById("root")!)
    openUpdateDialog()
    await quiet()
    const key = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)
    const fill = () => document.querySelector<HTMLElement>(".update-progress-fill:not([data-indeterminate])")
    /** How full the bar is drawn. */
    const drawn = () => {
      const bar = fill()
      return bar ? bar.getBoundingClientRect().width / bar.parentElement!.getBoundingClientRect().width : null
    }
    const notes = document.querySelector(".update-notes")!.firstElementChild

    // two thirds of it in one state and the rest in the next
    key(t("updater.download"))!.click()
    await until(() => document.querySelector("[role=progressbar]"))
    const from = performance.now()
    const steps: number[] = []
    let last = 0
    let prepared = false
    move({ downloaded: 4 * MB, total: 6 * MB })
    const whole = setTimeout(() => move({ downloaded: 6 * MB }), 120)
    while (!key(t("updater.restartToUpdate")) && performance.now() - from < 5000) {
      const now = drawn()
      if (now !== null) {
        steps.push(now - last)
        last = now
      }
      if (!prepared && document.querySelector(".update-progress-meta")?.textContent?.includes(t("updater.preparing"))) {
        prepared = true
        move({ status: "downloaded" })
      }
      await frame()
    }
    clearTimeout(whole)
    const took = Math.round(performance.now() - from)
    seen.push(
      `${took} ms, ${steps.length} frames, widest step ${Math.max(...steps).toFixed(3)}, ends ${last.toFixed(3)}`,
    )
    check(prepared, "a download whole but not yet in place says it is being prepared")
    check(Math.max(...steps) < 0.12, `the bar jumps: ${seen.at(-1)}`)
    check(Math.min(...steps) >= -0.001, `the bar runs back: ${seen.at(-1)}`)
    check(last > 0.99 && took < 3000, `the bar is full before the update is ready, and soon: ${seen.at(-1)}`)
    check(notes === document.querySelector(".update-notes")!.firstElementChild, "the release notes are drawn once")
  },
  { snapshot: () => seen },
)
