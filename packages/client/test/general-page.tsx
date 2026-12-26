// The general settings on a phone (test/ui.ts): the page stands whole, nothing to scroll, in either language, and has
// room left for the row an app that updates itself adds.
import { render } from "@solidjs/web"
import { chooseLocale } from "../src/i18n.ts"
import { openSettings } from "../src/settings-navigation.ts"
import { Settings } from "../src/settings.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const ROW = 56

runBrowserFixture(async ({ check }) => {
  const stats = {
    dbBytes: 660_000,
    freeBytes: 0,
    mediaBytes: 4_000_000,
    attachmentBytes: 20_000,
    oldLargeAttachmentCount: 0,
    oldLargeAttachmentBytes: 0,
  }
  globalThis.fetch = tracked(async (input) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.endsWith("/storage")) return Response.json(stats)
    if (url.endsWith("/models/names")) return Response.json({ version: "5d27b36", names: {} })
    if (url.endsWith("/host")) return Response.json({ version: "1.7.0" })
    if (url.endsWith("/network/proxy") || url.endsWith("/decision")) return Response.json(null)
    return Response.json([])
  })
  openSettings("general")
  render(() => <Settings />, document.getElementById("root")!)
  for (const locale of ["zh-CN", "en"] as const) {
    chooseLocale(locale)
    await quiet()
    await until(() => document.querySelectorAll(".general-group").length === 2)
    await quiet()
    const page = document.querySelector<HTMLElement>(".general-scroll")!
    const plate = document.querySelector<HTMLElement>(".general-plinth")!
    const links = [...document.querySelectorAll<HTMLElement>(".general-link span")]
    check(page.scrollHeight <= page.clientHeight, `${locale}: ${page.scrollHeight} in ${page.clientHeight}`)
    check(
      links.every((el) => el.scrollWidth <= el.clientWidth),
      `${locale}: every link's name is whole`,
    )
    plate.style.flexGrow = "0"
    const spare = page.clientHeight - page.scrollHeight
    const end = document.querySelector(".general-links")!.getBoundingClientRect().bottom
    const room = page.getBoundingClientRect().bottom - end - parseFloat(getComputedStyle(page).paddingBottom)
    check(spare === 0 && room >= ROW, `${locale}: a row more still fits: ${room}`)
    plate.style.flexGrow = ""
  }
})
