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

  // Another row pressed while the settings are still leaving: each model gets its own write, and no other's.
  const openRow = (n: number) => rows()[n].querySelector<HTMLElement>(".m-open")!.click()
  const foot = (words: string) => () =>
    [...document.querySelectorAll<HTMLElement>(".modal-foot button")].find(
      (b) => b.getClientRects().length && b.textContent === words,
    )
  const [remove, done] = [foot(t("providers.removeModel")), foot(t("common.done"))]
  const press = async (key: () => HTMLElement | undefined) => {
    if (!(await until(key))) throw new Error("the settings did not open")
    key()!.click()
  }
  const closed = async () => {
    await until(() => !done())
    await quiet()
  }
  const ids = () => registry.get(providers)[0].models.map((m) => m.id)
  const [auto, direct] = ids()
  // A modal leaves at once today; given a way out (at fifty times its speed, test/ui.ts) it is caught on it.
  const exit = document.createElement("style")
  exit.textContent = ".modal { transition: opacity 20s } .modal:is([data-ending-style], [data-closed]) { opacity: 0 }"
  document.head.append(exit)
  const leaving = async (key: () => HTMLElement | undefined) => {
    await press(key)
    check(
      await until(() => document.querySelector(".modal[data-ending-style]")),
      "the settings are still on their way out",
    )
  }

  openRow(0)
  await until(done)
  const effort = [...document.querySelectorAll<HTMLElement>(".effort-tick")].at(-1)!
  effort.click()
  await quiet()
  await leaving(done)
  openRow(0) // its own row again: the edit is still there
  await quiet()
  await press(done)
  await closed()
  check(registry.get(providers)[0].models[0].effort !== undefined, "an edit outlives its row pressed again")

  openRow(2)
  await leaving(remove)
  openRow(1)
  await quiet()
  await press(done)
  await closed()
  check(
    ids().join() === [auto, direct].join(),
    `the model removed goes, and the next one opened stays: ${ids().join()}`,
  )
  check(writes.length === 2, `one write for the edit, one for the removal: ${writes.length}`)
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
