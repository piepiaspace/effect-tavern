import type { DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { t } from "../src/i18n.ts"
import { Providers, DECISION } from "../src/providers.tsx"
import { decision, defaultProxy, providers, secrets } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const writes: DecisionConfig[] = []
let rejectWrite = false
let pendingWrite: Promise<void> | undefined
let pendingProbe: Promise<void> | undefined
let probing = false
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input.toString(), location.href).pathname
  if (path.endsWith("/decision/test")) {
    const config = registry.get(decision)
    probing = true
    await pendingProbe
    probing = false
    return Response.json({
      mode: config?.mode,
      model: "small",
      ok: true,
      ms: 27,
      url: "https://model.test/",
      method: "POST",
      status: 200,
      formats: [],
    })
  }
  if (path.endsWith("/decision") && init?.method === "PUT") {
    const body: DecisionConfig = JSON.parse(typeof init.body === "string" ? init.body : "")
    writes.push(body)
    await pendingWrite
    return rejectWrite ? new Response("write failed", { status: 500 }) : Response.json(body)
  }
  if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})
const key = { id: SecretId.make("key"), name: "Relay", type: "api_key", hint: "****" } as const
registry.set(secrets, [key])
registry.set(providers, [
  {
    id: ProviderId.make("relay"),
    name: "Relay",
    secret: key.id,
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "https://model.test" } },
    models: [{ id: ModelId.make("small") }],
  },
])
render(() => <Providers picked={DECISION} onPick={() => {}} onBack={() => {}} />, document.getElementById("root")!)
const click = async (selector: string, text?: string) => {
  const node = () =>
    [...document.querySelectorAll<HTMLElement>(selector)].find(
      (el) => el.getClientRects().length && (text === undefined || el.textContent.trim() === text),
    )
  if (!(await until(node))) throw Error("Missing control " + selector + " " + text)
  node()!.click()
  await quiet()
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
async function run() {
  await click("[data-slot=segmented-control-item]", t("decision.llm"))
  check(!writes[0], "Picking LLM mode alone cannot bind a model")
  await click('button.select[aria-label="' + t("decision.model") + '"]')
  await click(".popup-list .item", "small")
  const picked = registry.get(decision)
  check(
    picked?.mode === "llm" && picked.enabled && picked.target.provider === "relay" && picked.target.model === "small",
    "Selecting a model saves and enables the LLM connection by default",
  )
  await click('button[role="switch"][aria-label="' + t("decision.title") + '"]')
  check(registry.get(decision)?.enabled === false, "Flipping the switch disables the saved LLM connection")
  await click('button[role="switch"][aria-label="' + t("decision.title") + '"]')
  const config = registry.get(decision)
  check(config?.mode === "llm" && config.enabled, "Flipping the switch again re-enables the saved LLM connection")
  await click(".m-probe")
  check(
    document.querySelector(".resolved")?.textContent?.includes(t("decision.estimate")),
    "Connection test identifies structured estimate",
  )
  const modeButton = "[data-slot=segmented-control-item]"
  await click(modeButton, t("decision.native"))
  check(writes.length === 3 && registry.get(decision) === config, "Browsing dedicated mode retains the enabled LLM")
  check(
    document.querySelector<HTMLButtonElement>(".m-probe")?.disabled,
    "Connection test stays disabled while browsing an unsaved mode",
  )
  await click(modeButton, t("decision.llm"))
  check(
    document.querySelector('button.select[aria-label="' + t("decision.model") + '"]')?.textContent.includes("small"),
    "Returning to LLM shows the saved model",
  )
  await click(modeButton, t("decision.native"))
  registry.set(decision, { ...config, enabled: false })
  await quiet()
  check(
    document.querySelector('button.select[aria-label="' + t("decision.model") + '"]'),
    "A new saved config resets the preview tab",
  )
  const relay = registry.get(providers)[0]
  const slowProbe = Promise.withResolvers<void>()
  pendingProbe = slowProbe.promise
  document.querySelector<HTMLButtonElement>(".m-probe")!.click()
  check(await until(() => probing), "Probe opened on the old URL")
  registry.set(providers, [{ ...relay, endpoints: { "openai-compatible": { url: "https://next.test" } } }])
  check(
    await until(() => !document.querySelector<HTMLButtonElement>(".m-probe")?.disabled),
    "Editing the URL releases the old pending probe",
  )
  slowProbe.resolve()
  pendingProbe = undefined
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "A late response for the old URL cannot mark the new URL connected")
  await click(".m-probe")
  registry.set(secrets, [{ ...key }])
  await quiet()
  check(
    !document.querySelector(".m-probe.ok"),
    "Replacing a vault key invalidates its test even when the masked hint matches",
  )
  await click(".m-probe")
  registry.set(defaultProxy, false)
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Editing the inherited proxy invalidates the LLM test")
  registry.set(providers, [{ ...relay, proxy: false }])
  await click(".m-probe")
  registry.set(defaultProxy, "system")
  await quiet()
  check(document.querySelector(".m-probe.ok"), "A direct LLM connection keeps its test when the default proxy changes")
  registry.set(providers, [{ ...relay, proxy: "system" }])
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Editing the provider proxy invalidates the LLM test")
  for (const rows of [[{ ...relay, models: [] }], []]) {
    registry.set(providers, rows)
    await quiet()
    const selected = document.querySelector('button.select[aria-label="' + t("decision.model") + '"]')
    check(
      selected?.textContent.includes("small") && selected.textContent.includes(t("settings.removed")),
      "The removed target is named in settings",
    )
    check(!document.querySelector(".m-probe.ok"), "A removed model loses its previous connection result")
  }
  await click("[data-slot=segmented-control-item]", t("decision.native"))
  check(
    writes.length === 3 && registry.get(decision)?.mode === "llm",
    "Opening dedicated settings sends no configuration write",
  )
  check(
    document.querySelector<HTMLButtonElement>(".m-probe")?.disabled,
    "Dedicated test stays disabled until a dedicated setting is saved",
  )
  const slow = Promise.withResolvers<void>()
  pendingWrite = slow.promise
  const nativeType = (label: string, value: string) => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
    input.value = value
    input.dispatchEvent(new InputEvent("input", { bubbles: true }))
    return input
  }
  const leave = (input: HTMLInputElement) => input.dispatchEvent(new Event("change", { bubbles: true }))
  leave(nativeType(t("providers.apiUrl"), "https://decision.test/v1"))
  check(
    await until(() => {
      const last = writes.at(-1)
      return last?.mode === "native" && last.url === "https://decision.test/v1"
    }),
    "First write started",
  )
  const modelId = nativeType(t("decision.model"), "dedicated")
  slow.resolve()
  await quiet()
  check(modelId.value === "dedicated", "The first field's answer keeps the second being typed: " + modelId.value)
  leave(modelId)
  await quiet()
  const last = writes.at(-1)
  check(
    last?.mode === "native" && !last.enabled && last.url === "https://decision.test/v1" && last.model === "dedicated",
    "Editing a second field retains the pending change and preserves the disabled state",
  )
  await click(".m-probe")
  check(
    document.querySelector(".resolved")?.textContent?.includes(t("decision.distribution")),
    "Dedicated connection test identifies its distribution",
  )
  const proxy = 'button.select[aria-label="' + t("providers.proxy") + '"]'
  rejectWrite = true
  await click(proxy)
  await click(".popup-list .item", t("providers.proxyDirect"))
  check(
    document.querySelector(".warn[role=alert]")?.textContent === t("workshop.failed"),
    "A refused proxy write reports the settings save failure",
  )
  rejectWrite = false
  await click(proxy)
  await click(".popup-list .item", t("providers.proxyDirect"))
  const saved = registry.get(decision)
  check(
    saved?.mode === "native" && saved.proxy === false && !document.querySelector(".warn[role=alert]"),
    "Retrying the proxy save persists it and clears the failure",
  )
}
fixture.run(run, { snapshot: () => writes })
