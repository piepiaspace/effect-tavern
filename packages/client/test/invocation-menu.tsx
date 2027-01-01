import { render } from "@solidjs/web"
import { flush } from "solid-js"
import { InvocationMenu } from "../src/invocation-menu.tsx"
import { chooseLocale, t } from "../src/i18n.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

let failContext = true
globalThis.fetch = tracked(async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url.includes("/context")) {
    if (failContext) return Response.json({ message: "RAW_CONTEXT_BOOM" }, { status: 500 })
    return Response.json({ playerCatalog: [] })
  }
  if (url.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})

fixture.run(async () => {
  chooseLocale("en")
  render(
    () => <InvocationMenu quick={null} insert={() => {}} note={() => {}} upload={() => {}} choose={() => {}} />,
    document.getElementById("root")!,
  )
  flush()
  const alert = () => document.querySelector<HTMLElement>('.invocation-menu [role="alert"]')
  check(await until(() => alert() !== null), "a failed catalog read raises the menu's alert")
  check(
    alert()?.textContent?.includes(t("common.actionFailed")) === true &&
      !alert()?.textContent?.includes("RAW_CONTEXT_BOOM"),
    "the alert words the failure in the client's own words, never the raw message",
  )
  chooseLocale("zh-CN")
  flush()
  check(alert()?.textContent?.includes(t("common.actionFailed")) === true, "the alert redraws on a locale switch")
  failContext = false
  alert()?.querySelector<HTMLButtonElement>("button")?.click()
  check(await until(() => alert() === null), "Retry clears the alert once the catalog reads")
})
