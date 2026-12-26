// A provider's model rows (test/ui.ts): on a phone the name has a line to itself and the row opens the model's settings,
// where removing is; the test stays on the row. On a wide page every key is in the row.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { registry } from "../src/atom.ts"
import { t } from "../src/i18n.ts"
import { nameTable, providers } from "../src/library.ts"
import { Providers } from "../src/providers.tsx"
import { AppToasts } from "../src/toast.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import type { InputCommand } from "./ui.ts"
import "../src/app.css"

const LONG = "a-preview-model-with-a-name-longer-than-any-phone-is-wide-20261225"
const id = ProviderId.make("harbor")

runBrowserFixture(async ({ check, post }) => {
  let tests = 0
  const writes: Provider[] = []
  globalThis.fetch = tracked(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.includes("__")) return post(input, init)
    if (url.endsWith("/test")) {
      tests += 1
      return Response.json([])
    }
    if (init?.method === "PUT" && typeof init.body === "string") {
      const body: Provider = JSON.parse(init.body)
      writes.push(body)
      return Response.json([{ ...body, id }])
    }
    if (url.endsWith("/models/names")) return Response.json({ version: "", names: {} })
    return Response.json([])
  })
  render(
    () => (
      <>
        <Providers picked={id} onPick={() => {}} onBack={() => {}} />
        <AppToasts />
      </>
    ),
    document.getElementById("root")!,
  )
  await quiet()
  const opus = { name: "Claude Opus 5.6", family: "claude", reasoning: true, tools: true, vision: true }
  registry.set(nameTable, { version: "", names: { "anthropic/claude-opus-5-6": opus } })
  registry.set(providers, [
    {
      id,
      name: "Harbor",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://harbor.example/v1" } },
      models: ["auto/claude-opus-5-6", "anthropic/claude-opus-5-6", LONG].map((m) => ({ id: ModelId.make(m) })),
    },
  ])
  await quiet()

  const rows = () => [...document.querySelectorAll<HTMLElement>(".m-row")]
  const box = (row: HTMLElement, sel: string) => row.querySelector(sel)!.getBoundingClientRect()
  const at = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button")
  check(rows().length === 3, `three models are listed: ${rows().length}`)
  for (const row of rows()) {
    row.scrollIntoView({ block: "center" })
    const whole = row.getBoundingClientRect()
    const name = box(row, ".keep-tail")
    check(name.width >= whole.width * 0.5, `the name has the line: ${name.width} of ${whole.width}`)
    check(row.scrollWidth <= row.clientWidth, `nothing leaves the row: ${row.scrollWidth} in ${row.clientWidth}`)
    const open = at(name.left + 8, name.top + name.height / 2)
    check(open?.getAttribute("aria-label") === t("providers.modelSettings"), "a press on the name opens the settings")
    const probe = box(row, ".m-probe")
    check(
      at(probe.left + probe.width / 2, probe.top + probe.height / 2)?.classList.contains("m-probe"),
      "the test takes its own press",
    )
    check(!row.querySelector(".m-remove")?.getClientRects().length, "removing is not on the row")
  }
  const twin = rows().find((row) => row.querySelector(".m-caps"))!
  check(box(twin, ".m-caps").top >= box(twin, ".keep-tail").bottom, "the capabilities are under the name")
  check(box(twin, ".detail").left >= box(twin, ".m-caps").right, "the path follows the capabilities")

  // Removing from the settings: the model goes, and the settings make that one write.
  const last = rows().at(-1)!
  last.querySelector<HTMLElement>(".m-open")!.click()
  const remove = () =>
    [...document.querySelectorAll<HTMLElement>(".modal-foot button")].find(
      (b) => b.getClientRects().length && b.textContent === t("providers.removeModel"),
    )
  if (!(await until(remove))) throw new Error("the settings offer no removal")
  remove()!.click()
  await quiet()
  check(await until(() => rows().length === 2 && !remove()), "the removed model leaves the list, the settings closed")
  await quiet()
  check(writes.length === 1 && writes[0].models.length === 2, `one write, without it: ${writes.length}`)
  check(tests === 0, "no press tested a model")

  await post("/__input", {
    method: "POST",
    body: JSON.stringify({ kind: "size", width: 1200, height: 800 } satisfies InputCommand),
  })
  await until(() => innerWidth === 1200)
  await quiet()
  const wide = rows()[0]
  const keys = [...wide.querySelectorAll("button")].map((b) => b.getBoundingClientRect())
  check(
    keys.length === 3 && keys.every((k, i) => k.width > 0 && (i === 0 || k.left >= keys[i - 1].right)),
    "a wide row keeps the test, the settings and removing side by side",
  )
  check(wide.offsetHeight < 48, `a wide row is one line: ${wide.offsetHeight}`)
})
