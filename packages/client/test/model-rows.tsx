// A provider's model rows (test/ui.ts): a press anywhere on a row opens the model's settings, its own keys apart. On a
// phone the name has a line to itself, and removing is in the settings; a wide row keeps it beside the test. A model's settings give it to the
// tasks of the roles built in, and to no companion. Providers, owners and models are each listed by name, whatever order they are stored in.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import { builtinRoles, NARRATOR, worksOf } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { modelOptions } from "../src/connections.ts"
import { chooseLocale, t } from "../src/i18n.ts"
import { agents, nameTable, providers } from "../src/library.ts"
import { Providers } from "../src/providers.tsx"
import { AppToasts } from "../src/toast.tsx"
import { runBrowserFixture } from "./fixture-runner.ts"
import { rolesHost, running } from "./fixtures.ts"
import { quiet, tracked, until } from "./settle.ts"
import type { InputCommand } from "./ui.ts"
import "../src/app.css"

const LONG = "a-preview-model-with-a-name-longer-than-any-phone-is-wide-20261225"
const id = ProviderId.make("harbor")

runBrowserFixture(async ({ check, post }) => {
  let tests = 0
  let failProviderPut = false
  const writes: Provider[] = []
  const elsewhere = { provider: ProviderId.make("elsewhere"), model: ModelId.make("m") }
  const roles = rolesHost({ [NARRATOR]: running(elsewhere, "narrate") })
  globalThis.fetch = tracked(async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString()
    if (url.includes("__")) return post(input, init)
    if (url.endsWith("/test")) {
      tests += 1
      return Response.json([])
    }
    if (init?.method === "PUT" && typeof init.body === "string") {
      if (failProviderPut) return Response.json({ message: "refused" }, { status: 500 })
      const at = new URL(url, location.href).pathname.split("/").at(-1)!
      const body: Provider = { ...JSON.parse(init.body), id: ProviderId.make(at) }
      writes.push(body)
      return Response.json(registry.get(providers).map((p) => (p.id === body.id ? body : p)))
    }
    if (url.endsWith("/providers/harbor/models"))
      return Response.json(["glm-5.10", "zeta-1", "deepseek-v4", "glm-5.4"].map((m) => ({ id: m })))
    const path = url.replace(/^.*\/api/, "")
    if (/^\/(agents|receipts)/.test(path))
      return roles.answer(init?.method ?? "GET", path, init?.body as string) ?? Response.json({})
    if (url.endsWith("/models/names")) return Response.json({ version: "", names: {} })
    if (url.endsWith("/stories")) return Response.json({ current: null, stories: [] })
    return Response.json([])
  })
  const [picked, setPicked] = createSignal<string | undefined>(id)
  render(
    () => (
      <>
        <Providers picked={picked()} onPick={setPicked} onBack={() => {}} />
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
  const mid = (r: DOMRect) => at(r.left + r.width / 2, r.top + r.height / 2)
  /** Along the row's middle, from edge to edge: every key met, in order. */
  const met = (row: HTMLElement) => {
    const r = row.getBoundingClientRect()
    const keys = new Set<string>()
    for (let x = r.left + 2; x < r.right - 1; x += 2) {
      const key = at(x, r.top + r.height / 2)
      keys.add(key?.matches(".m-open") ? "open" : (key?.className ?? "nothing"))
    }
    return [...keys]
  }
  check(rows().length === 3, `three models are listed: ${rows().length}`)
  for (const row of rows()) {
    row.scrollIntoView({ block: "center" })
    const whole = row.getBoundingClientRect()
    const name = box(row, ".keep-tail")
    check(name.width >= whole.width * 0.5, `the name has the line: ${name.width} of ${whole.width}`)
    check(row.scrollWidth <= row.clientWidth, `nothing leaves the row: ${row.scrollWidth} in ${row.clientWidth}`)
    check(met(row).join() === "open,m-probe", `the row opens the settings, the test apart: ${met(row).join()}`)
    check(at(name.left + 8, name.top + name.height / 2)?.matches(".m-open"), "a press on the name opens them")
    check(mid(box(row, ".m-probe"))?.matches(".m-probe"), "the test takes its own press")
    check(!row.querySelector(".m-remove")?.getClientRects().length, "removing is not on the row")
  }
  const twin = rows().find((row) => row.querySelector(".m-caps"))!
  check(box(twin, ".m-caps").top >= box(twin, ".keep-tail").bottom, "the capabilities are under the name")
  check(box(twin, ".detail").left >= box(twin, ".m-caps").right, "the path follows the capabilities")

  // Another row pressed while the settings are still leaving: each model gets its own write, and no other's.
  const rowOf = (model: string) =>
    rows().find((row) => row.querySelector(`[aria-label="${t("providers.probeOne", { model })}"]`))!
  const openRow = (model: string) => rowOf(model).querySelector<HTMLElement>(".m-open")!.click()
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

  openRow(auto)
  await until(done)
  const output = document.querySelector<HTMLInputElement>(`.modal input[aria-label="${t("models.maxOutput")}"]`)!
  const [typed, said] = [undefined, "::placeholder"].map((part) => parseFloat(getComputedStyle(output, part).fontSize))
  check(output.placeholder === t("models.unset") && typed >= 16, `iOS zooms to no field: ${typed}`)
  check(said === 14, `and a placeholder stays at the interface's size: ${said}`)
  const effort = [...document.querySelectorAll<HTMLElement>(".effort-tick")].at(-1)!
  effort.click()
  await quiet()
  await leaving(done)
  openRow(auto) // its own row again: the edit is still there
  await quiet()
  await press(done)
  await closed()
  check(registry.get(providers)[0].models[0].effort !== undefined, "an edit outlives its row pressed again")

  openRow(LONG)
  await leaving(remove)
  openRow(direct)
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
    "a wide row keeps its face, the test and removing side by side",
  )
  check(met(wide).join() === "open,m-probe,icon sm m-remove", `a wide row opens the settings too: ${met(wide).join()}`)
  const known = rows().find((row) => row.querySelector(".m-caps"))!
  check(mid(box(known, ".m-caps"))?.matches(".m-open"), "what the model can do is no gap in it")
  check(!wide.querySelector(".m-open")!.closest("[data-tip]"), "and no tip stands over it")
  const face = wide.getBoundingClientRect()
  await post("/__input", {
    method: "POST",
    body: JSON.stringify({ kind: "click", x: face.left + face.width / 2, y: face.top + 3 } satisfies InputCommand),
  })
  await press(done)
  await closed()
  check(wide.offsetHeight < 48, `a wide row is one line: ${wide.offsetHeight}`)

  // A model's settings give it to the tasks with none, then to every one; a provider that is off gives none.
  const given = () => [...document.querySelectorAll<HTMLButtonElement>(`[aria-label="${t("agents.models")}"] button`)]
  const offers = () => given().map((b) => `${b.textContent}${b.disabled ? "-" : ""}`)
  const says = (n: number, all: number) =>
    [t("agents.fill", { n }) + (n ? "" : "-"), t("agents.assign", { n: all }) + (all ? "" : "-")].join()
  const runsOn = (work: string) => roles.of(NARRATOR).works?.[work]?.model
  const total = builtinRoles(roles.list()).flatMap(worksOf).length
  registry.set(agents, roles.list())
  openRow(direct)
  await until(done)
  check(offers().join() === says(total - 1, total), `each key says how many tasks it changes: ${offers().join()}`)
  given()[0].click()
  await until(() => roles.batches.length === 1)
  await quiet()
  check(offers().join() === says(0, 1), `the one with a model of its own is left: ${offers().join()}`)
  check(runsOn("narrate")?.model === elsewhere.model, "and it keeps it")
  check(runsOn("polish")?.provider === id && runsOn("polish")?.model === direct, "the others run on this model")
  given()[1].click()
  await until(() => roles.batches.length === 2)
  await quiet()
  check(offers().join() === says(0, 0), `with none left to change, both keys are off: ${offers().join()}`)
  check(runsOn("narrate")?.model === direct, "then every one does")
  registry.update(providers, (list) => list.map((p) => ({ ...p, enabled: false })))
  roles.put(NARRATOR, {})
  registry.set(agents, roles.list())
  await quiet()
  const taskGroup = () => document.querySelector<HTMLElement>(`[aria-label="${t("agents.models")}"]`)
  check(
    taskGroup()?.textContent?.includes(t("agents.providerDisabled")),
    `a disabled provider explains why bulk assignment is unavailable: ${taskGroup()?.textContent}`,
  )
  check(
    given().length === 1 && given()[0].textContent?.trim() === t("providers.enable") && !given()[0].disabled,
    `a disabled provider offers an inline enable button instead of verb buttons: ${offers().join()}`,
  )
  chooseLocale("en")
  await quiet()
  check(
    taskGroup()?.textContent?.includes(t("agents.providerDisabled")) &&
      given()[0]?.textContent?.trim() === t("providers.enable"),
    `disabled-provider notice and button update on locale switch: ${taskGroup()?.textContent}`,
  )
  chooseLocale("zh-CN")
  await quiet()
  // make an unsaved draft edit on the model while the provider is disabled
  const directEffort = [...document.querySelectorAll<HTMLElement>(".modal .effort-tick")].at(-1)!
  directEffort.click()
  await quiet()
  // failed enable shows saveFailed toast and keeps dialog open
  failProviderPut = true
  given()[0].click()
  check(
    await until(() => document.querySelector(".app-toast")?.textContent?.includes(t("common.saveFailed"))),
    "failed provider enable shows saveFailed toast",
  )
  check(
    !!done() && given().length === 1 && !registry.get(providers)[0].enabled,
    "failed enable keeps dialog open and provider disabled",
  )
  failProviderPut = false
  // successful enable keeps ModelDialog open, preserves draft, and reveals active verb buttons with accurate counts
  given()[0].click()
  check(
    await until(() => offers().join() === says(2, 2)),
    `enabling provider reveals active verb buttons with accurate counts: ${offers().join()}`,
  )
  check(!!done() && registry.get(providers)[0].enabled, "ModelDialog stays open after enabling provider")
  check(
    writes.length === 3 && writes[2].enabled && writes[2].models.find((m) => m.id === direct)?.effort === undefined,
    "enabling provider persists only enabled state and keeps model draft untouched",
  )
  await press(done)
  await closed()
  check(
    writes.length === 4 && writes[3].enabled && writes[3].models.find((m) => m.id === direct)?.effort !== undefined,
    `closing ModelDialog commits the preserved model draft: ${writes.length}`,
  )

  // Stored in the order they were added; listed by name.
  const [harbor] = registry.get(providers)
  const named = (key: string, name: string, models: readonly string[]): Provider => ({
    ...harbor,
    id: ProviderId.make(key),
    name,
    models: models.map((m) => ({ id: ModelId.make(m) })),
  })
  registry.set(providers, [
    named("zoo", "Zoo", ["z"]),
    named("harbor", "Harbor", ["deepseek-v3", "zhipu-1", "glm-5.10", "glm-5.4", "deepseek-r1"]),
    named("aqua", "aqua", ["a"]),
  ])
  await quiet()
  const texts = (root: ParentNode, sel: string) => [...root.querySelectorAll(sel)].map((el) => el.textContent)
  const page = document.querySelector(".detail-scroll")!
  const lists = (root: ParentNode, want: readonly string[], what: string) => {
    const got = [...root.querySelectorAll("details.group")].map(
      (g) => `${g.querySelector("summary > span")!.textContent}: ${texts(g, ".m-name .keep-tail").join(" ")}`,
    )
    check(got.join() === want.join(), `${what}: ${got.join(", ")}`)
  }
  const key = (root: ParentNode, label: string) => root.querySelector<HTMLElement>(`[aria-label="${label}"]`)!
  const rail = () => texts(document, ".master-list .p-name").join()
  check(rail() === "aqua,Harbor,Zoo", `the providers are listed by name: ${rail()}`)
  lists(page, ["deepseek: deepseek-r1 deepseek-v3", "glm: glm-5.4 glm-5.10", "zhipu: zhipu-1"], "owners and models")

  const glm = page.querySelectorAll<HTMLDetailsElement>("details.group")[1]
  glm.open = false
  key(rowOf("deepseek-v3"), t("providers.removeModel")).click()
  await until(() => rows().length === 4)
  await quiet()
  lists(page, ["deepseek: deepseek-r1", "glm: glm-5.4 glm-5.10", "zhipu: zhipu-1"], "a removal moves no group")

  key(page, t("providers.addManually")).click()
  const field = () => document.querySelector<HTMLInputElement>(`[placeholder="${t("models.modelIdExample")}"]`)
  await until(() => field()?.getClientRects().length)
  field()!.value = "glm-5.9"
  field()!.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  field()!.form!.requestSubmit()
  await until(() => rows().length === 5)
  await quiet()
  lists(page, ["deepseek: deepseek-r1", "glm: glm-5.4 glm-5.9 glm-5.10", "zhipu: zhipu-1"], "an added model")
  check(glm.isConnected && !glm.open, "a folded group stays folded as its models come and go")
  const menu = modelOptions(registry.get(providers)).map((o) => o.label)
  check(menu.join() === "a,deepseek-r1,glm-5.4,glm-5.9,glm-5.10,zhipu-1,z", `the menus' order: ${menu.join()}`)

  const sync = [...page.querySelectorAll("button")].find((b) => b.textContent?.trim() === t("providers.sync"))!
  sync.click()
  const drawer = () => document.querySelector(".drawer-body")
  await until(() => drawer()?.querySelector(".m-row"))
  await quiet()
  lists(drawer()!, ["deepseek: deepseek-v4", "glm: glm-5.4 glm-5.10", "zeta: zeta-1"], "the listing")
  check(!mid(box(drawer()!.querySelector<HTMLElement>(".m-row")!, ".m-face")), "a row that opens nothing is no key")

  // With none picked the first is shown; renamed past the others, it is still the one shown.
  setPicked(undefined)
  await quiet()
  const name = () => document.querySelector<HTMLInputElement>(".detail-header .name input")!
  check(name().value === "aqua", `the first by name is shown: ${name().value}`)
  name().value = "Zulu"
  name().dispatchEvent(new InputEvent("input", { bubbles: true }))
  name().dispatchEvent(new Event("change", { bubbles: true }))
  await until(() => rail() === "Harbor,Zoo,Zulu")
  await quiet()
  check(rail() === "Harbor,Zoo,Zulu", `a rename moves it in the list: ${rail()}`)
  check(name().value === "Zulu", `the one renamed stays shown: ${name().value}`)
})
