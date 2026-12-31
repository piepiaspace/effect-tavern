// The general settings on a phone (test/ui.ts): the page stands whole, nothing to scroll, in either language, and has
// room left for the row an app that updates itself adds. The recent transcript's ceiling is committed in place.
import { render } from "@solidjs/web"
import { windowBudget } from "@effect-tavern/runtime/src/budget.ts"
import { registry } from "../src/atom.ts"
import { chooseLocale } from "../src/i18n.ts"
import { budget } from "../src/library.ts"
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
  // the recent transcript's ceiling as the server keeps it: the app's default until the player sets one
  let install: { ceiling: number | null } | undefined
  const sent: (number | null)[] = []
  /** Budget writes held open, one per PUT in order: each answers once released, refused when `fail`. */
  const holds: { gate: Promise<void>; fail: boolean }[] = []
  const budgetRoute = async (init?: RequestInit) => {
    if (init?.method === "PUT") {
      const { budget } = JSON.parse(init.body as string) as { budget: { ceiling: number | null } }
      sent.push(budget.ceiling)
      const held = holds.shift()
      await held?.gate
      if (held?.fail) return Response.json({ message: "refused" }, { status: 500 })
      install = budget
    }
    return Response.json(windowBudget({ install, defaultCeiling: 128_000 }))
  }
  globalThis.fetch = tracked(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.endsWith("/storage")) return Response.json(stats)
    if (url.endsWith("/models/names")) return Response.json({ version: "5d27b36", names: {} })
    if (url.endsWith("/budget")) return budgetRoute(init)
    if (url.endsWith("/host")) return Response.json({ version: "1.7.0" })
    if (url.endsWith("/network/proxy")) return Response.json(null)
    if (url.endsWith("/decision")) return Response.json({ providers: [], active: null })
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
  chooseLocale("zh-CN")
  await quiet()

  // The recent transcript's ceiling: one whole number in place, written on commit and never while typed; emptied, none.
  const box = () => document.querySelector<HTMLInputElement>('input[aria-label="近期原文"]')!
  const reads = (text: string) => until(() => box().value === text)
  const type = (text: string) => {
    box().focus()
    box().value = text
    box().dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  const enter = (text: string) => {
    type(text)
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  }
  const stands = (ceiling: number | null) => until(() => registry.get(budget)?.ceiling === ceiling)
  const hold = (fail = false) => {
    const d = Promise.withResolvers<void>()
    holds.push({ gate: d.promise, fail })
    return d
  }
  check(await reads("128000"), `untouched, the box holds the app's default bare: ${box().value}`)
  type("200000")
  await quiet()
  check(!sent.length, "typing writes nothing")
  box().blur()
  check((await stands(200_000)) && (await reads("200000")), `leaving the box commits it: ${sent.join()}`)
  enter("48000")
  check((await stands(48_000)) && (await reads("48000")), `so does Enter: ${sent.join()}`)
  enter("48000")
  box().blur()
  await quiet()
  check(sent.length === 2, `committing the ceiling in force writes nothing: ${sent.join()}`)
  enter("")
  check((await stands(null)) && box().value === "" && box().placeholder === "不限制", "emptied, the box reads 不限制")

  // Each commit is judged on the ceiling the write before it left, and a refused one takes back its own edit alone; the
  // box shows the newest commit while it is on its way, then the ceiling as it stands.
  enter("64000")
  await stands(64_000)
  sent.length = 0
  const back = hold()
  enter("32000")
  await until(() => sent.length === 1)
  enter("64000")
  check(await reads("64000"), `the box shows the latest commit while the writes are on their way: ${box().value}`)
  back.resolve()
  await until(() => sent.length === 2)
  await quiet()
  check(
    sent.join() === "32000,64000" && registry.get(budget)?.ceiling === 64_000,
    `changed back before the first write answered, the last commit stands: ${sent.join()}`,
  )
  const refused = hold(true)
  enter("16000")
  await until(() => sent.at(-1) === 16_000)
  enter("8000")
  refused.resolve()
  check((await stands(8000)) && (await reads("8000")), `a refused write leaves the newer commit: ${sent.join()}`)
  const alone = hold(true)
  enter("4000")
  await until(() => sent.at(-1) === 4000)
  alone.resolve()
  check(await reads("8000"), `a refused write alone goes back to what is stored: ${box().value}`)
  // a whole number box: Alt with an arrow steps by one like any step, never to a fraction
  for (const type of ["keydown", "keyup"]) {
    box().dispatchEvent(new KeyboardEvent(type, { key: "ArrowUp", altKey: true, bubbles: true, cancelable: true }))
    await quiet()
  }
  check(await stands(8001), `Alt and an arrow step a whole token: ${box().value}`)
})
