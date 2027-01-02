import {
  DECISION_FORMATS,
  type DecisionProvider,
  type DecisionSettings,
  type DecisionTarget,
} from "@effect-tavern/provider/src/decision.ts"
import type { Provider, SecretView } from "@effect-tavern/provider/src/providers.ts"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { registry } from "../src/atom.ts"
import { Confirm } from "../src/controls.tsx"
import { chooseLocale, locale, t } from "../src/i18n.ts"
import { decision, defaultProxy, providers, secrets } from "../src/library.ts"
import { DECISION } from "../src/providers.tsx"
import { Settings } from "../src/settings.tsx"
import { openSettings, pane } from "../src/settings-navigation.ts"
import { wide } from "../src/viewport.ts"
import { strayCorners } from "./corners.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { missized, offAxis, overreach, pointerCursors, ragged } from "./reach.ts"
import { settingsRead } from "./settings-reads.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const agent = createAgent()

let state: DecisionSettings = { providers: [], active: null }
let storedSecrets: SecretView[] = [{ id: SecretId.make("key"), name: "Relay", type: "api_key", hint: "sk-rel****1234" }]
const writes: Array<{ method: string; path: string; body?: unknown }> = []
let pendingProbe: Promise<void> | undefined
let probing = false
let probeOk = true
/** Where each probe went, and what the page's writes wait for before they land. */
const probed: string[] = []
let slowWrites: Promise<void> | undefined
let failNextPutProvider = false
let failNextActive = false
let failNextPutLlm = false

globalThis.fetch = tracked(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString(), location.href)
  const path = url.pathname
  const method = init?.method ?? "GET"
  const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined

  if (path === "/api/decision" && method === "GET") return Response.json(state)

  const testMatch = path.match(/^\/api\/decision\/providers\/([^/]+)\/test$/)
  if (testMatch && method === "POST") {
    const id = decodeURIComponent(testMatch[1])
    const p = state.providers.find((x) => x.id === id)
    const model = (body as { model: string }).model
    probing = true
    await pendingProbe
    probing = false
    const targetUrl =
      p?.exact && p.url?.trim()
        ? p.url.trim()
        : `${(p?.url?.trim() || DECISION_FORMATS[p?.format ?? "openrouter"].url).replace(/\/+$/, "")}${DECISION_FORMATS[p?.format ?? "openrouter"].path}`
    probed.push(targetUrl)
    return Response.json(
      probeOk
        ? { model, ok: true, ms: 27, url: targetUrl, method: "POST", status: 200, formats: [] }
        : { model, ok: false, ms: 42, url: targetUrl, method: "POST", status: 401, formats: [], error: "Unauthorized" },
    )
  }

  const putMatch = path.match(/^\/api\/decision\/providers\/([^/]+)$/)
  if (putMatch && method === "PUT") {
    await slowWrites
    if (failNextPutProvider) {
      failNextPutProvider = false
      writes.push({ method, path, body })
      return Response.json({ message: "provider save failed" }, { status: 400 })
    }
    const id = ProviderId.make(decodeURIComponent(putMatch[1]))
    const next: DecisionProvider = { id, ...(body as Omit<DecisionProvider, "id">) }
    writes.push({ method, path, body: next })
    const exists = state.providers.some((x) => x.id === id)
    const nextProviders = exists ? state.providers.map((x) => (x.id === id ? next : x)) : [...state.providers, next]
    const active =
      state.active && state.active.provider === id && !next.models.includes(state.active.model) ? null : state.active
    state = { providers: nextProviders, active }
    return Response.json(state)
  }

  if (putMatch && method === "DELETE") {
    const id = decodeURIComponent(putMatch[1])
    writes.push({ method, path })
    const active = state.active?.provider === id ? null : state.active
    state = { providers: state.providers.filter((x) => x.id !== id), active }
    return Response.json(state)
  }

  if (path === "/api/decision/active" && method === "PUT") {
    writes.push({ method, path, body })
    if (failNextActive) {
      failNextActive = false
      return Response.json({ message: "decision pick failed" }, { status: 400 })
    }
    const target = body as DecisionTarget | null
    if (target !== null) {
      const p = state.providers.find((x) => x.id === target.provider)
      if (!p || !p.enabled || !p.models.includes(target.model))
        return Response.json({ message: "invalid decision active target" }, { status: 400 })
    }
    state = { ...state, active: target }
    return Response.json(state)
  }

  const llmMatch = path.match(/^\/api\/providers\/([^/]+)$/)
  if (llmMatch && method === "PUT") {
    writes.push({ method, path, body })
    if (failNextPutLlm) {
      failNextPutLlm = false
      return Response.json({ message: "provider save failed" }, { status: 400 })
    }
    const { rev: _, ...entry } = body as Omit<Provider, "id"> & { rev?: string }
    const next: Provider = { ...entry, id: ProviderId.make(decodeURIComponent(llmMatch[1])) }
    return Response.json([...registry.get(providers).filter((x) => x.id !== next.id), next])
  }

  if (path === "/api/secrets" && method === "POST") {
    const s = body as { name: string; type?: "api_key" | "auth_token"; value: string }
    const created = {
      id: SecretId.make(`sec-${storedSecrets.length + 1}`),
      name: s.name,
      type: s.type ?? ("api_key" as const),
      hint: "sk-new****9999",
    }
    storedSecrets = [...storedSecrets, created]
    return Response.json(created)
  }
  const keyMatch = path.match(/^\/api\/secrets\/([^/]+)$/)
  if (keyMatch && method === "PUT") {
    await slowWrites
    writes.push({ method, path, body })
    storedSecrets = storedSecrets.map((s) => (s.id === keyMatch[1] ? { ...s, hint: "sk-re****0000" } : s))
    return Response.json(storedSecrets)
  }
  if (keyMatch && method === "DELETE") {
    writes.push({ method, path })
    const gone = decodeURIComponent(keyMatch[1])
    storedSecrets = storedSecrets.filter((s) => s.id !== gone)
    return Response.json(storedSecrets)
  }
  if (path === "/api/secrets" && method === "GET") return Response.json(storedSecrets)
  if (path.match(/^\/api\/secrets\/[^/]+\/value$/)) return Response.json({ value: "sk-secret-value-1234567890" })
  if (path === "/api/stories") return Response.json({ current: null, stories: [] })
  if (path === "/api/models/names") return Response.json({ version: "", names: {} })
  return settingsRead(path) ?? Response.json([])
})

registry.set(secrets, storedSecrets)
registry.set(providers, [])
registry.set(decision, state)
openSettings("providers")
render(
  () => (
    <>
      <Settings />
      <Confirm />
    </>
  ),
  document.getElementById("root")!,
)

const visible = <T extends HTMLElement>(selector: string) =>
  [...document.querySelectorAll<T>(selector)].filter((el) => el.getClientRects().length > 0)

const click = async (selector: string, text?: string) => {
  const node = () => visible<HTMLElement>(selector).find((el) => text === undefined || el.textContent?.trim() === text)
  if (!(await until(node))) throw Error("Missing control " + selector + " " + text)
  node()!.click()
  await quiet()
}

const enter = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  input.dispatchEvent(new Event("change", { bubbles: true }))
  return input
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}

const measure = (where: string) => {
  for (const c of strayCorners(document)) check(false, `${where} stray corner: ${c}`)
  for (const k of overreach(document)) check(false, `${where} overreach: ${k}`)
  for (const r of ragged(document)) check(false, `${where} ragged: ${r}`)
  for (const f of missized(document)) check(false, `${where} missized: ${f}`)
  for (const p of pointerCursors(document)) check(false, `${where} hand cursor: ${p}`)
  for (const a of offAxis(document)) check(false, `${where} off-axis: ${a}`)
}

async function run() {
  await quiet()
  // 1. Switch from LLM tab to Decision tab via the top-level Segment control (no bottom singleton row).
  const segItems = visible<HTMLElement>("[data-slot=segmented-control-item]")
  check(
    segItems.some((el) => el.textContent?.trim() === t("providers.llmTab")) &&
      segItems.some((el) => el.textContent?.trim() === t("providers.decisionTab")),
    "Top-level LLM / Decision segment is mounted",
  )
  check(!document.querySelector(".master-card .avatar svg"), "Orphaned bottom Decision singleton button is removed")
  await click("[data-slot=segmented-control-item]", t("providers.decisionTab"))
  if (!wide()) check(pane() === "list", "Switching segment on mobile stays on list")
  measure("decision empty list")

  // 2. Add first Decision provider (OpenRouter) with initial model cloudflare/clef-flash -> auto-activates.
  await click(".master-foot .btn", t("providers.addProvider"))
  const modal = () => document.querySelector<HTMLElement>(".modal[data-open]")!
  check(await until(modal), "Add decision provider modal opened")
  const nameIn = modal().querySelector<HTMLInputElement>(`input[placeholder="${DECISION_FORMATS.openrouter.name}"]`)!
  const keyIn = modal().querySelector<HTMLInputElement>(`input[placeholder="${t("providers.enterKey")}"]`)!
  const modelIn = modal().querySelector<HTMLInputElement>(`input[placeholder="${DECISION_FORMATS.openrouter.model}"]`)!
  enter(nameIn, "OpenRouter Main")
  enter(keyIn, "sk-or-test-0123456789")
  enter(modelIn, "cloudflare/clef-flash")
  await click(".modal .btn.primary", t("common.add"))
  check(await until(() => registry.get(decision).providers.length === 1), "First decision provider saved")
  const first = registry.get(decision).providers[0]
  check(first.format === "openrouter" && first.models[0] === "cloudflare/clef-flash", "Provider fields saved")
  check(
    registry.get(decision).active?.provider === first.id &&
      registry.get(decision).active?.model === "cloudflare/clef-flash",
    "First provider initial model auto-activated",
  )
  await quiet()
  measure("decision provider detail")

  // Verify all visible interactive controls are agent-named.
  const controls = agent.snapshot().filter((entry) => !entry.offPage)
  for (const entry of controls) check(entry.label, `${entry.component} ${entry.ref} has no name`)

  // 3. Per-model probe, stale cancellation on URL edit, and invalidation on proxy/vault changes.
  const slowProbe = Promise.withResolvers<void>()
  pendingProbe = slowProbe.promise
  visible<HTMLButtonElement>(".m-probe")[0].click()
  check(await until(() => probing), "Model probe started")
  const urlInput = visible<HTMLInputElement>(`input[aria-label="${t("providers.apiUrl")}"]`)[0]
  urlInput.value = "https://relay.example/v1"
  urlInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
  check(
    await until(
      () =>
        document.querySelector(".detail-card .resolved")?.textContent?.trim() ===
        `https://relay.example/v1${DECISION_FORMATS.openrouter.path}`,
    ),
    "Inline API URL preview updates immediately before blur",
  )
  urlInput.dispatchEvent(new Event("change", { bubbles: true }))
  urlInput.blur()
  check(
    await until(() => !visible<HTMLButtonElement>(".m-probe")[0]?.disabled),
    "Editing URL invalidates in-flight probe",
  )
  slowProbe.resolve()
  pendingProbe = undefined
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Late response for old URL does not mark new URL ok")
  await click(".m-probe")
  check(
    document.querySelector(".m-probe.ok") &&
      [...document.querySelectorAll(".resolved")].some((el) => el.textContent?.includes(t("decision.distribution"))),
    "Model probe succeeds and shows probability distribution label",
  )

  // Replacing the vault key object invalidates the probe.
  registry.set(
    secrets,
    registry.get(secrets).map((s) => (s.id === first.secret ? { ...s } : s)),
  )
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Replacing vault key invalidates probe")

  // Changing global proxy invalidates inherited probe.
  await click(".m-probe")
  registry.set(defaultProxy, false)
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Changing inherited default proxy invalidates probe")

  // 4. Request Config drawer: switch protocol to System One, enable Exact URL, add custom header, set direct proxy.
  await click(`button[aria-label="${t("providers.requestConfig")}"]`)
  check(await until(() => document.querySelector(".side-drawer")), "Request config drawer opened")
  const drawer = document.querySelector<HTMLElement>(".side-drawer")!
  drawer.querySelector<HTMLButtonElement>(`button.select[aria-label="${t("decision.service")}"]`)!.click()
  await quiet()
  await click(".popup-list .item", DECISION_FORMATS.systemone.name)
  drawer.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${t("decision.exact")}"]`)!.click()
  await quiet()
  const drawerUrl = drawer.querySelector<HTMLInputElement>(`input[aria-label="${t("providers.apiUrl")}"]`)!
  const cfUrl = "https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef"
  enter(drawerUrl, cfUrl)
  await quiet()
  check(
    drawer.querySelector(".resolved")?.textContent?.trim() === cfUrl,
    "Exact URL preview shows endpoint verbatim without /systemone suffix",
  )
  drawer.querySelector<HTMLButtonElement>(`button.select[aria-label="${t("providers.proxy")}"]`)!.click()
  await quiet()
  await click(".popup-list .item", t("providers.proxyDirect"))
  drawer.querySelector<HTMLButtonElement>(".btn.sm.ghost")!.click()
  await quiet()
  enter(drawer.querySelector<HTMLInputElement>(`input[aria-label="${t("providers.headerNameLabel")}"]`)!, "x-cf-trace")
  enter(drawer.querySelector<HTMLInputElement>(`input[aria-label="${t("providers.headerValueLabel")}"]`)!, "1")
  await click(".side-drawer .btn.primary", t("common.save"))
  await quiet()
  const updated = registry.get(decision).providers[0]
  check(
    updated.format === "systemone" &&
      updated.exact === true &&
      updated.url === cfUrl &&
      updated.proxy === false &&
      updated.headers?.["x-cf-trace"] === "1" &&
      updated.models.includes(ModelId.make("cloudflare/clef-flash")),
    "Protocol switch & exact URL saved without wiping models",
  )

  // Explicit direct proxy preserves probe when defaultProxy changes.
  await click(".m-probe")
  registry.set(defaultProxy, "system")
  await quiet()
  check(document.querySelector(".m-probe.ok"), "Direct proxy keeps probe result when global default changes")

  // Failed probe shows ProbeError.
  probeOk = false
  await click(".m-probe")
  check(!!document.querySelector(".probe-err"), "Failed model probe renders ProbeError")
  probeOk = true

  // 5. Add a second model and click it to switch the active Decision model.
  await click(".block-title .btn.sm", t("models.addModel"))
  const addModelModal = () => document.querySelector<HTMLElement>(".modal[data-open]")!
  check(await until(addModelModal), "Add decision model modal opened")
  enter(addModelModal().querySelector<HTMLInputElement>("input")!, "cloudflare/clef")
  await click(".modal .btn.primary", t("common.add"))
  check(await until(() => registry.get(decision).providers[0]?.models.length === 2), "Second model added to provider")
  await click(`button[aria-label="${t("decision.selectModel", { model: "cloudflare/clef" })}"]`)
  check(
    registry.get(decision).active?.model === "cloudflare/clef",
    "Clicking model row sets it as active Decision model",
  )
  check(
    document.querySelector(".m-row .tag.ok")?.textContent?.trim() === t("decision.active"),
    "Active model renders green Active badge",
  )
  if (wide()) check(!!document.querySelector(".master-list .dot.on"), "Active enabled provider lights sidebar dot")

  // Clicking the active model row again clears decision.active via PUT /decision/active (null).
  await click(`button[aria-label="${t("decision.clearModel", { model: "cloudflare/clef" })}"]`)
  check(
    registry.get(decision).active === null &&
      writes.at(-1)?.path === "/api/decision/active" &&
      writes.at(-1)?.body === null,
    "Clicking active model row sends null and clears active selection",
  )
  check(!document.querySelector(".m-row .tag.ok"), "Clearing active model removes Active badge")
  if (wide()) check(!document.querySelector(".master-list .dot.on"), "Clearing active model turns off sidebar dot")
  // Re-activate cloudflare/clef before testing disabled provider state.
  await click(`button[aria-label="${t("decision.selectModel", { model: "cloudflare/clef" })}"]`)
  check(registry.get(decision).active?.model === "cloudflare/clef", "Model can be re-activated after clearing")

  // 6. Disabling provider preserves active selection, shows muted paused badge, disables unselected rows;
  //    mobile back returns to list; failed add rolls back secret and shows inline error.
  await click(`.detail-header button[role="switch"][aria-label="${t("providers.enabled")}"]`)
  check(
    registry.get(decision).providers[0]?.enabled === false &&
      registry.get(decision).active?.model === "cloudflare/clef",
    "Disabling provider preserves active selection",
  )
  check(!document.querySelector(".m-row .tag.ok"), "Disabled provider never shows green Active badge")
  check(
    document.querySelector(".m-row .tag:not(.ok)")?.textContent?.trim() === t("decision.paused"),
    "Disabled provider shows muted Paused badge on selected model",
  )
  if (wide()) check(!document.querySelector(".master-list .dot.on"), "Disabling provider turns off sidebar dot")
  const unselectedBtn = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${t("decision.selectModel", { model: "cloudflare/clef-flash" })}"]`,
  )
  const selectedBtn = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${t("decision.clearModel", { model: "cloudflare/clef" })}"]`,
  )
  check(unselectedBtn?.disabled === true, "Unselected model row is disabled while provider is off")
  check(selectedBtn?.disabled === false, "Selected paused model row stays clickable to clear")

  // New locale keys update reactively on language switch.
  const prevLocale = locale()
  chooseLocale(prevLocale === "en" ? "zh-CN" : "en")
  await quiet()
  check(
    document.querySelector(".m-row .tag:not(.ok)")?.textContent?.trim() === t("decision.paused") &&
      !!document.querySelector(`button[aria-label="${t("decision.clearModel", { model: "cloudflare/clef" })}"]`),
    "New decision locale keys update reactively on language switch",
  )
  chooseLocale(prevLocale)
  await quiet()

  if (!wide()) {
    await click(`.detail-header button[aria-label="${t("controls.backToList")}"]`)
    check(pane() === "list", "Mobile back returns from Decision detail to Decision list")
  }
  await click(".master-foot .btn", t("providers.addProvider"))
  check(await until(() => document.querySelector(".modal[data-open]")), "Second add provider modal opened")
  const m2 = document.querySelector<HTMLElement>(".modal[data-open]")!
  const m2Name = m2.querySelector<HTMLInputElement>(`input[placeholder="${DECISION_FORMATS.openrouter.name}"]`)!
  const m2Key = m2.querySelector<HTMLInputElement>(`input[placeholder="${t("providers.enterKey")}"]`)!
  enter(m2Name, "Google Backup")
  enter(m2Key, "sk-backup-temp-0123456789")
  const secretsBeforeFail = storedSecrets.length
  failNextPutProvider = true
  await click(".modal .btn.primary", t("common.add"))
  check(
    await until(() => m2.querySelector('[role="alert"]')?.textContent?.trim() === t("common.actionFailed")),
    "Failed provider add renders localized inline error",
  )
  check(!!document.querySelector(".modal[data-open]"), "Failed provider add keeps modal open")
  check(
    m2Name.value === "Google Backup" && m2Key.value === "sk-backup-temp-0123456789",
    "Draft stays intact after error",
  )
  check(
    storedSecrets.length === secretsBeforeFail &&
      writes.some((w) => w.method === "DELETE" && w.path.startsWith("/api/secrets/")),
    "Failed provider add deletes newly created secret with zero orphans",
  )
  enter(m2Key, "")
  await quiet()
  check(!m2.querySelector('[role="alert"]'), "Editing input clears inline error")
  await click(".modal .btn.primary", t("common.add"))
  check(
    await until(() => registry.get(decision).providers.length === 2),
    "Multiple Decision providers coexist side by side",
  )
  check(
    registry.get(decision).active?.provider === first.id,
    "Adding a second provider does not overwrite existing active selection",
  )

  // 7. Deep link to DECISION lands on Decision tab cleanly.
  openSettings("providers", DECISION)
  await quiet()
  check(
    visible<HTMLElement>("[data-slot=segmented-control-item]").some(
      (el) => el.textContent?.trim() === t("providers.decisionTab") && el.getAttribute("aria-checked") === "true",
    ) || !wide(),
    "Deep linking to DECISION opens Decision tab",
  )

  // 8. A probe pressed right after an edit goes out on what was typed, and its result stays: the edit's own save clears
  //    only what came before it.
  const edited = "https://relay.example/v2/clef"
  const heldUrl = Promise.withResolvers<void>()
  slowWrites = heldUrl.promise
  probed.length = 0
  enter(visible<HTMLInputElement>(`.detail-card input[aria-label="${t("providers.apiUrl")}"]`)[0], edited)
  visible<HTMLButtonElement>(".m-probe")[0].click()
  heldUrl.resolve()
  check(await until(() => document.querySelector(".m-probe.ok")), "A probe pressed on an unsaved address answers")
  await quiet()
  check(document.querySelectorAll(".m-probe.ok").length === 1, "The address's save leaves the probe that waited for it")
  check(probed.length === 1 && probed[0] === edited, `The probe went to the address typed: ${probed.join(" ")}`)

  const heldKey = Promise.withResolvers<void>()
  slowWrites = heldKey.promise
  probed.length = 0
  const keyField = visible<HTMLInputElement>(`.detail-card input[aria-label="${t("providers.apiKey")}"]`)[0]
  keyField.value = "sk-or-rotated-0123456789"
  keyField.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await until(() => true)
  visible<HTMLButtonElement>(".block-title .btn.sm")
    .find((el) => el.textContent?.trim() === t("providers.probeAll"))!
    .click()
  await until(() => true)
  check(probed.join() === "", "Testing every model waits for the key")
  heldKey.resolve()
  slowWrites = undefined
  check(
    await until(() => document.querySelectorAll(".m-probe.ok").length === 2),
    "Testing every model right after typing a key tests them all",
  )
  await quiet()
  check(probed.length === 2 && document.querySelectorAll(".m-probe.ok").length === 2, "Each once, and the results stay")

  // 9. The vault key under the list opens the vault on the tab it was pressed on, whatever is picked on the other.
  const relay = ProviderId.make("llm-relay")
  registry.set(providers, [
    { id: relay, name: "Relay", enabled: true, defaultFormat: "gemini", endpoints: {}, models: [] },
  ])
  openSettings("providers", relay)
  await quiet()
  if (!wide()) await click(`.detail-header button[aria-label="${t("controls.backToList")}"]`)
  await click("[data-slot=segmented-control-item]", t("providers.decisionTab"))
  await click(`.master-foot button[aria-label="${t("common.vault")}"]`)
  const rows = [...document.querySelectorAll(".master-list .p-name")].map((el) => el.textContent)
  check(
    rows.includes("OpenRouter Main") && !rows.includes("Relay"),
    `The vault key keeps the Decision tab: ${rows.join(", ")}`,
  )
  await click(`.side-drawer button[aria-label="${t("common.close")}"]`)

  const toList = async () => {
    if (!wide() && pane() !== "list") await click(`.detail-header button[aria-label="${t("controls.backToList")}"]`)
  }

  // 10. A provider saved whose model could not be picked is there all the same: the dialog closes on it, and adding it
  //     again is not what is asked for.
  await toList()
  state = { ...state, active: null }
  registry.set(decision, state)
  await click(".master-foot .btn", t("providers.addProvider"))
  const open = () => document.querySelector<HTMLElement>(".modal[data-open]")
  const field = (placeholder: string) => open()!.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!
  check(await until(open), "The add dialog opens for a third Decision provider")
  const decisionCount = state.providers.length
  enter(field(DECISION_FORMATS.openrouter.name), "Unpicked")
  enter(field(t("providers.enterKey")), "sk-unpicked-0123456789")
  enter(field(DECISION_FORMATS.openrouter.model), "cloudflare/clef")
  failNextActive = true
  await click(".modal .btn.primary", t("common.add"))
  check(await until(() => !open()), "A refused pick does not hold the dialog open")
  const unpicked = state.providers.find((x) => x.name === "Unpicked")
  check(state.providers.length === decisionCount + 1 && state.active === null, "The provider is saved once, unpicked")
  check(
    storedSecrets.some((s) => s.id === unpicked?.secret),
    "and keeps its key",
  )

  // 11. An LLM provider refused says why in the dialog and leaves no key behind; the same draft then goes through.
  openSettings("providers", relay)
  await quiet()
  await toList()
  await click(".master-foot .btn", t("providers.addProvider"))
  check(await until(open), "The add dialog opens for an LLM provider")
  const held = storedSecrets.map((s) => s.id).join()
  const removed = () => writes.filter((w) => w.method === "DELETE" && w.path.startsWith("/api/secrets/")).length
  const removedBefore = removed()
  enter(field(t("providers.nameExample")), "Harbor")
  enter(field(t("providers.enterKey")), "sk-harbor-0123456789")
  failNextPutLlm = true
  await click(".modal .btn.primary", t("common.add"))
  check(
    await until(() => open()?.querySelector('[role="alert"]')?.textContent?.trim() === t("common.actionFailed")),
    "A refused LLM provider says so in the dialog",
  )
  check(
    removed() === removedBefore + 1 && storedSecrets.map((s) => s.id).join() === held,
    `A refused LLM provider leaves no key in the vault: ${storedSecrets.map((s) => s.name).join(", ")}`,
  )
  check(
    field(t("providers.nameExample")).value === "Harbor" &&
      field(t("providers.enterKey")).value === "sk-harbor-0123456789",
    "and its draft stays",
  )
  await click(".modal .btn.sm", t("providers.setDefault"))
  check(!open()!.querySelector('[role="alert"]'), "Any edit of the draft clears the error")
  await click(".modal .btn.primary", t("common.add"))
  check(await until(() => !open()), "The same draft then saves")
  const harbor = registry.get(providers).find((x) => x.name === "Harbor")
  check(
    storedSecrets.some((s) => s.id === harbor?.secret && s.name === "Harbor"),
    "with the one key it points at",
  )

  // 12. The same on a provider's own page: a new key its provider did not take is not left in the vault, and what was
  //     typed is back in the field.
  openSettings("providers", relay)
  await quiet()
  const keys = storedSecrets.map((s) => s.id).join()
  const ownKey = () => visible<HTMLInputElement>(`.detail-card input[aria-label="${t("providers.apiKey")}"]`)[0]
  const typeKey = async () => {
    ownKey().focus()
    enter(ownKey(), "sk-relay-0123456789")
    await until(() => true)
    ownKey().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await quiet()
  }
  failNextPutLlm = true
  await typeKey()
  check(storedSecrets.map((s) => s.id).join() === keys, "A key the provider did not take leaves the vault")
  check(ownKey().value === "sk-relay-0123456789", `and is back in the field: ${ownKey().value}`)
  await typeKey()
  const relayed = registry.get(providers).find((x) => x.id === relay)
  check(
    storedSecrets.some((s) => s.id === relayed?.secret && s.name === "Relay") && ownKey().value === "",
    "Entered again, it is the provider's",
  )
}

fixture.run(run, { snapshot: () => writes })
