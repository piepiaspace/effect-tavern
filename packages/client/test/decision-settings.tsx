import { DRIVERS, type DecisionConfig } from "@effect-tavern/provider/src/decision.ts"
import { SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { t } from "../src/i18n.ts"
import { Providers, DECISION } from "../src/providers.tsx"
import { decision, defaultProxy, secrets } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until, withheld } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const agent = createAgent()
const writes: DecisionConfig[] = []
let rejectWrite = false
let pendingWrite: Promise<void> | undefined
let pendingProbe: Promise<void> | undefined
let probing = false
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input.toString(), location.href).pathname
  if (path.endsWith("/decision/test")) {
    probing = true
    await pendingProbe
    probing = false
    return Response.json({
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
    if (pendingWrite) {
      const answer = pendingWrite
      pendingWrite = undefined
      await withheld(answer)
    }
    return rejectWrite ? new Response("write failed", { status: 500 }) : Response.json(body)
  }
  if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})
const key = { id: SecretId.make("key"), name: "Relay", type: "api_key", hint: "****" } as const
registry.set(secrets, [key])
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
  const controls = agent.snapshot().filter((entry) => !entry.offPage)
  for (const entry of controls) check(entry.label, `${entry.component} ${entry.ref} has no name`)
  for (const label of [t("decision.title"), t("decision.service"), t("providers.apiKey"), t("providers.proxy")])
    check(
      controls.some((entry) => entry.label === label),
      `${label} is visible to the agent`,
    )
  check(!document.querySelector("[data-slot=segmented-control-item]"), "Decision settings have one model path")
  check(
    !document.querySelector('button.select[aria-label="' + t("decision.model") + '"]'),
    "Model ID is editable directly",
  )
  check(writes.length === 0, "Opening dedicated settings leaves the config unsaved")
  check(document.querySelector<HTMLButtonElement>(".m-probe")?.disabled, "Connection testing waits for a saved config")
  await click('button[role="switch"][aria-label="' + t("decision.title") + '"]')
  check(registry.get(decision)?.enabled === true, "Enabling creates the dedicated decision config")
  await click('button[role="switch"][aria-label="' + t("decision.title") + '"]')
  const config = registry.get(decision)!
  check(!config.enabled, "The saved dedicated config can be disabled")
  const input = (label: string) => document.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
  const enter = (label: string, value: string) => {
    const field = input(label)
    field.value = value
    field.dispatchEvent(new InputEvent("input", { bubbles: true }))
    field.dispatchEvent(new Event("change", { bubbles: true }))
    return field
  }
  enter(t("decision.model"), "small")
  enter(t("providers.apiUrl"), "https://decision.test/v1")
  await quiet()
  check(registry.get(decision)?.model === "small", "Model ID is saved in the dedicated config")
  const slowProbe = Promise.withResolvers<void>()
  pendingProbe = slowProbe.promise
  document.querySelector<HTMLButtonElement>(".m-probe")!.click()
  check(await until(() => probing), "Probe opened on the saved decision connection")
  enter(t("providers.apiUrl"), "https://next.test/v1")
  check(
    await until(() => !document.querySelector<HTMLButtonElement>(".m-probe")?.disabled),
    "Editing the URL releases the old pending probe",
  )
  slowProbe.resolve()
  pendingProbe = undefined
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "A late response for the old URL cannot mark the new URL connected")
  await click(".m-probe")
  check(
    document.querySelector(".resolved")?.textContent?.includes(t("decision.distribution")),
    "Connection test identifies its probability distribution",
  )
  const keyField = 'button.select[aria-label="' + t("providers.apiKey") + '"]'
  const slow = Promise.withResolvers<void>()
  await click(keyField)
  pendingWrite = slow.promise
  await click(".popup-list .item", key.name + " · ****")
  const started = writes.at(-1)
  check(started?.secret === key.id, "Selecting a vault key writes the dedicated config")
  const modelId = enter(t("decision.model"), "dedicated")
  slow.resolve()
  await quiet()
  check(modelId.value === "dedicated", "A pending save keeps the second field's typed value")
  pendingWrite = undefined
  const last = writes.at(-1)
  check(last?.secret === key.id && last.model === "dedicated", "The next save includes the pending key and model")
  await click(".m-probe")
  registry.set(secrets, [{ ...key }])
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Replacing a vault key invalidates its test even when its hint matches")
  await click(".m-probe")
  registry.set(defaultProxy, false)
  await quiet()
  check(!document.querySelector(".m-probe.ok"), "Changing the inherited proxy invalidates its test")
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
    saved?.proxy === false && !document.querySelector(".warn[role=alert]"),
    "Retrying the proxy save persists it and clears the failure",
  )
  await click(".m-probe")
  registry.set(defaultProxy, "system")
  await quiet()
  check(document.querySelector(".m-probe.ok"), "A direct decision connection keeps its test when the default changes")
  const service = controls.find((entry) => entry.label === t("decision.service"))!
  const picked = service.items?.find((item) => item.label === DRIVERS.openai.name)
  check(picked, "The service options are available to the agent")
  const changed = await agent.act({ steps: [{ ref: service.ref, action: "setValue", args: [picked.label] }] })
  check(changed.ok, "The agent can select a dedicated service")
  await quiet()
  const next = registry.get(decision)
  check(
    next?.driver === "openai" && next.model === DRIVERS.openai.model && !next.url,
    "Changing service resets its URL and model",
  )
  check(next.secret === key.id && next.proxy === false, "Changing service preserves key and proxy choices")
}
fixture.run(run, { snapshot: () => writes })
