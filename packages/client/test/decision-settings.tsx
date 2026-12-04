import type { DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { t } from "../src/i18n.ts"
import { Providers, DECISION } from "../src/providers.tsx"
import { decision, providers, registry } from "../src/store.ts"
import { defects, quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const bridge = installDiagnosticsBridge()
bridge.begin()
const submit = globalThis.fetch
const writes: DecisionConfig[] = []
let pendingWrite: Promise<void> | undefined
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input.toString(), location.href).pathname
  if (path.endsWith("/decision/test"))
    return Response.json({
      mode: writes.at(-1)?.mode,
      model: "small",
      ok: true,
      ms: 27,
      url: "https://model.test/",
      method: "POST",
      status: 200,
      formats: [],
    })
  if (path.endsWith("/decision") && init?.method === "PUT") {
    const body: DecisionConfig = JSON.parse(typeof init.body === "string" ? init.body : "")
    writes.push(body)
    await pendingWrite
    return Response.json(body)
  }
  return Response.json([])
})
registry.set(providers, [
  {
    id: ProviderId.make("relay"),
    name: "Relay",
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
  check(writes.length === 0, "Picking LLM mode alone cannot bind a model")
  await click('button.select[aria-label="' + t("decision.model") + '"]')
  await click(".popup-list .item", "Relay · small")
  const config = registry.get(decision)
  check(
    config?.mode === "llm" && config.enabled && config.target.provider === "relay" && config.target.model === "small",
    "Selecting a model enables the saved LLM connection",
  )
  await click(".m-probe")
  check(
    document.querySelector(".resolved")?.textContent?.includes(t("decision.estimate")),
    "Connection test identifies structured estimate",
  )
  const relay = registry.get(providers)[0]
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
  check(writes.at(-1)?.mode === "native" && !writes.at(-1)?.enabled, "Dedicated mode has its own connection")
  const slow = Promise.withResolvers<void>()
  pendingWrite = slow.promise
  const nativeEdit = (label: string, value: string) => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
    input.value = value
    input.dispatchEvent(new Event("change", { bubbles: true }))
  }
  nativeEdit(t("providers.apiUrl"), "https://decision.test/v1")
  check(
    await until(() => {
      const last = writes.at(-1)
      return last?.mode === "native" && last.url === "https://decision.test/v1"
    }),
    "First write started",
  )
  nativeEdit(t("decision.model"), "dedicated")
  slow.resolve()
  await quiet()
  const last = writes.at(-1)
  check(
    last?.mode === "native" && last.url === "https://decision.test/v1" && last.model === "dedicated",
    "Editing a second field retains the pending change",
  )
  await click(".m-probe")
  check(
    document.querySelector(".resolved")?.textContent?.includes(t("decision.distribution")),
    "Dedicated connection test identifies its distribution",
  )
}
const failures: string[] = []
run()
  .catch((e) => failures.push(String(e)))
  .finally(() => {
    failures.push(...defects(bridge.end().diagnostics).map((d) => d.message + " at " + d.loc))
    void submit("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: writes }) })
  })
