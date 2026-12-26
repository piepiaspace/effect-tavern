// The composer's bottom sheets, opened while Android's keyboard is up (test/ui.ts): taking the focus sends the keyboard
// away, and the WebView grows under the sheet while it is still on its way in. It comes to rest in view all the same
// (patches/@ui-sdk%2Fcore: the scroll the growth clamped is put back).
import { render } from "@solidjs/web"
import { Home } from "../src/home.tsx"
import { t } from "../src/i18n.ts"
import { Shell } from "../src/shell.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import type { InputCommand } from "./ui.ts"
import "../src/app.css"

const TALL = 844
const TYPING = 480

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked((input, init) => post(input, init))
  const size = (height: number) =>
    post("/__input", {
      method: "POST",
      body: JSON.stringify({ kind: "size", width: 390, height } satisfies InputCommand),
    })
  // The page's animations run fifty times as fast (test/ui.ts); a sheet's at its own pace, so the growth lands within it.
  const animate = Element.prototype.animate
  let grew = false
  Element.prototype.animate = function (...args) {
    const animation = animate.apply(this, args)
    if (this.hasAttribute("data-driver")) animation.playbackRate = 1 / 50
    return animation
  }
  const sheet = () => document.querySelector<HTMLElement>('[data-driver="scroll-snap"]')
  addEventListener("resize", () => {
    if (innerHeight === TALL)
      grew =
        sheet()
          ?.getAnimations()
          .some((a) => a.playState !== "finished") ?? false
  })

  render(
    () => (
      <Shell>
        <Home />
      </Shell>
    ),
    document.getElementById("root")!,
  )
  await quiet()

  for (const key of [
    `[aria-label="${t("composer.more")}"]`,
    '.composer .foot [aria-haspopup]:not([aria-label="' + t("composer.more") + '"])',
  ]) {
    await size(TYPING)
    check(await until(() => innerHeight === TYPING), "the keyboard is up")
    document.querySelector<HTMLElement>(".composer textarea:not(.note)")!.focus()
    await quiet()
    grew = false
    document.querySelector<HTMLElement>(key)!.click()
    check(await until(sheet), `${key} opens a sheet`)
    await size(TALL)
    check(await until(() => innerHeight === TALL), "the keyboard is gone")
    check(grew, `${key}: the page grew while the sheet was on its way`)
    await quiet()
    const { top, bottom } = sheet()!.getBoundingClientRect()
    check(
      top < TALL - 40 && Math.abs(bottom - TALL) < 40,
      `${key}: the sheet rests in view: ${top}..${bottom} of ${TALL}`,
    )
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    )
    check(await until(() => !sheet()), `${key}: the sheet closes`)
  }
})
