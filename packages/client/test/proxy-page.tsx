// General settings: the saved proxy's draft, validation, failed writes and return to the host default; the model-name
// table's upstream version hash, its update by hand (up-to-date, updated, failed).
import { render } from "@solidjs/web"
import { Settings } from "../src/settings.tsx"
import { openSettings } from "../src/settings-navigation.ts"
import { AppToasts } from "../src/toast.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const writes: unknown[] = []
let fail = false
let offline = false
let pulledVersion = "5d27b36"
const SHIPPED = "5d27b36"
const UPDATED = "a9c4e12"
globalThis.fetch = tracked(async (input, init) => {
  const url = input instanceof Request ? input.url : input.toString()
  if (url.endsWith("/network/proxy") && init?.method === "PUT" && typeof init.body === "string") {
    const value: unknown = JSON.parse(init.body)
    writes.push(value)
    return fail ? new Response("write failed", { status: 500 }) : Response.json(value)
  }
  if (url.endsWith("/network/proxy")) return Response.json(null)
  if (url.endsWith("/decision")) return Response.json({ providers: [], active: null })
  if (url.endsWith("/models/names")) {
    if (init?.method !== "POST") return Response.json({ version: SHIPPED, names: {} })
    return offline ? new Response("unreachable", { status: 502 }) : Response.json({ version: pulledVersion, names: {} })
  }
  if (url.endsWith("/host")) return Response.json({ version: "0.22.0" })
  return Response.json([])
})
const select = () => document.querySelector<HTMLButtonElement>('button[aria-label="默认网络代理"]')!
const address = () => document.querySelector<HTMLInputElement>('input[aria-label="代理地址"]')
const alert = () => document.querySelector('[role="alert"]')?.textContent
const enter = async (value: string) => {
  const input = address()!
  input.focus()
  input.value = value
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.blur()
  await quiet()
}
runBrowserFixture(
  async ({ failures, check }) => {
    window.addEventListener("error", (e) => failures.push(e.message))
    window.addEventListener("unhandledrejection", (e) => failures.push(String(e.reason)))
    openSettings("general")
    render(
      () => (
        <>
          <Settings />
          <AppToasts />
        </>
      ),
      document.getElementById("root")!,
    )
    await quiet()
    check(document.body.textContent?.includes("v0.22.0") === true, "general section must show the host version")
    select().click()
    const custom = () =>
      [...document.querySelectorAll<HTMLElement>(".popup-list .item")].find(
        (el) => el.textContent?.trim() === "自定义代理地址",
      )
    if (!(await until(custom))) throw new Error("proxy menu did not open")
    custom()!.click()
    await quiet()
    await enter("127.0.0.1:7890")
    check(writes.length === 0 && !!alert(), "invalid address must show an error without saving")
    fail = true
    await enter("socks5h://proxy.test:7890")
    check(
      !!alert() && address()?.value === "socks5h://proxy.test:7890",
      "failed save must keep the draft and show the error",
    )
    fail = false
    await enter("socks5h://proxy.test:7890")
    check(writes.at(-1) === "socks5h://proxy.test:7890" && !alert(), "retry must save the SOCKS alias")
    await enter("")
    check(
      writes.at(-1) === null && !address() && select().textContent?.trim() === "跟随系统环境",
      "clearing the address must restore system mode",
    )
    const update = () => document.querySelector<HTMLButtonElement>('button[aria-label="更新模型名称表"]')!
    const version = () => update().previousElementSibling?.textContent
    check(version() === SHIPPED, `the name table must show its upstream short hash (got ${version()})`)
    update().click()
    check(
      !!(await until(() => !!document.querySelector(".app-toast")?.textContent?.includes("模型名称表已是最新版本"))),
      "an unchanged pull must toast up-to-date",
    )
    pulledVersion = UPDATED
    update().click()
    check(
      !!(await until(
        () =>
          version() === UPDATED && !!document.querySelector(".app-toast")?.textContent?.includes("模型名称表已更新"),
      )),
      "a newer pull must advance the short hash and toast updated",
    )
    offline = true
    update().click()
    await quiet()
    check(
      version() === UPDATED &&
        !update().disabled &&
        !!document.querySelector(".app-toast")?.textContent?.includes("模型名称表更新失败"),
      "a failed update must toast error and keep the version",
    )
  },
  { snapshot: () => writes },
)
