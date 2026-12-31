// Guided first-run provider setup & unified zero-provider routing in a real browser (test/ui.ts):
// 1. With zero providers, Home (.home-first), Card warning badge, Story composer tray, no-model stage failures, and
//    Providers empty state all show provider setup copy and open the guided setup dialog without navigating away.
// 2. Presets (OpenAI, Anthropic, Gemini, Custom) pre-fill name, format, and base URL while focusing the API key field.
// 3. When listModels fails, inline error + Retry + manual model ID fallback let the user finish setup in the same dialog.
// 4. When listModels succeeds, search filtering, multi-model selection, and batch fill-unset work with the undo toast,
//    and Home's setup card hides once a model is available.
// 5. When an enabled provider has models but narrate is unset, Card, Story composer, and no-model stage failures show
//    "Choose a model" and route directly to Settings -> Agents (Narrator / narrate).
import { render } from "@solidjs/web"
import type { ListedModel, Provider, SecretView } from "@effect-tavern/provider/src/providers.ts"
import { BUILTIN_AGENTS } from "@effect-tavern/runtime/src/agents/index.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { CardId, ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { Show, createSignal } from "solid-js"
import { NARRATOR, stageTask } from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { CardPage } from "../src/card.tsx"
import { card as cardAtom } from "../src/card-view.ts"
import { Composer } from "../src/composer.tsx"
import { Home } from "../src/home.tsx"
import { t } from "../src/i18n.ts"
import { agents, cards, providers, secrets } from "../src/library.ts"
import { Providers } from "../src/providers.tsx"
import { pickedAtom, section } from "../src/settings-navigation.ts"
import { Shell } from "../src/shell.tsx"
import { Failed } from "../src/stage-failures.tsx"
import { page } from "../src/tab-state.ts"
import { wide } from "../src/viewport.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { makeCardView, rolesHost } from "./fixtures.ts"
import { settingsRead } from "./settings-reads.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const host = rolesHost({}, BUILTIN_AGENTS, PAGES, [])
let storedProviders: Provider[] = []
let storedSecrets: SecretView[] = []
let failListModels = false
let remoteListed: ListedModel[] = []
let listCalls = 0
const writes: string[] = []

const testCard: CardView = makeCardView({
  id: CardId.make("lantern"),
  title: "Lantern Keep",
  summary: "A lighthouse by the fog.",
  greetings: [{ text: "The fog rolls in." }],
})

registry.set(providers, [])
registry.set(secrets, [])
registry.set(cards, [])
registry.set(agents, host.list())
registry.set(cardAtom, testCard)

globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  if (method !== "GET") writes.push(`${method} ${path}`)

  if (method === "POST" && path === "/secrets") {
    const raw = typeof init?.body === "string" ? init.body : "{}"
    const body = JSON.parse(raw) as { name: string; type?: SecretView["type"] }
    const created: SecretView = {
      id: SecretId.make(`sec_${storedSecrets.length + 1}`),
      name: body.name,
      type: body.type ?? "api_key",
      hint: "sk-••••",
    }
    storedSecrets = [...storedSecrets, created]
    return Response.json(created)
  }
  if (method === "GET" && path === "/secrets") return Response.json(storedSecrets)

  if (method === "PUT" && path.startsWith("/providers/")) {
    const id = ProviderId.make(path.slice("/providers/".length))
    const raw = typeof init?.body === "string" ? init.body : "{}"
    const body = JSON.parse(raw) as Omit<Provider, "id">
    const next: Provider = { ...body, id }
    storedProviders = [...storedProviders.filter((p) => p.id !== id), next]
    return Response.json(storedProviders)
  }
  if (method === "GET" && path === "/providers") return Response.json(storedProviders)
  if (method === "GET" && /^\/providers\/[^/]+\/models$/.test(path)) {
    listCalls++
    if (failListModels) return Response.json({ message: "upstream unavailable" }, { status: 502 })
    return Response.json(remoteListed)
  }
  if (method === "GET" && path === "/stories") return Response.json({ current: null, stories: [] })
  if (/^\/(agents|receipts)/.test(path)) return host.answer(method, path, init?.body as string) ?? Response.json({})
  return (method === "GET" ? settingsRead(url) : undefined) ?? Response.json({})
})

type ViewMode = "home" | "card" | "story" | "providers"
const [viewMode, setViewMode] = createSignal<ViewMode>("home")
const [pickedProvider, setPickedProvider] = createSignal<string | undefined>(undefined)

const pg = read(page)
render(
  () => (
    <div style={{ position: "relative", height: "100vh" }}>
      <Shell>
        <Show when={viewMode() === "home"}>
          <Home />
        </Show>
        <Show when={viewMode() === "card"}>
          <CardPage />
        </Show>
        <Show when={viewMode() === "story"}>
          <div class="p-4 flex flex-col gap-4">
            <div class="stage-fail-probe">
              <Failed error={{ code: "no-model", message: "" }} task={stageTask("narrate")} />
            </div>
            <Composer />
          </div>
        </Show>
        <Show when={viewMode() === "providers"}>
          <div class="settings-body flex flex-1 min-h-0">
            <Providers picked={pickedProvider()} onPick={setPickedProvider} onBack={() => {}} />
          </div>
        </Show>
      </Shell>
    </div>
  ),
  document.getElementById("root")!,
)

const setupModal = () => document.querySelector<HTMLElement>(".provider-setup")
const closeSetup = async () => {
  const btn = setupModal()?.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.close")}"]`)
  btn?.click()
  await until(() => setupModal() === null)
  await quiet()
}
const buttonWithText = (root: ParentNode, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)
const setFieldValue = (el: HTMLInputElement, value: string) => {
  el.value = value
  el.dispatchEvent(new Event("input", { bubbles: true }))
}

fixture.run(
  async () => {
    await quiet()

    // 1. Home empty-shelf shows Setup provider card and opens guided setup dialog with responsive presentation.
    const homeSetupBtn = buttonWithText(document.querySelector(".home-first")!, t("app.goProviders"))
    check(homeSetupBtn !== undefined, "Home .home-first shows Setup provider card when zero providers exist")
    homeSetupBtn?.click()
    check(await until(() => setupModal() !== null), "Home Setup provider card opens guided setup dialog")
    await quiet()
    check(
      setupModal()?.getAttribute("data-presentation") === (wide() ? "dialog" : "sheet"),
      `guided setup dialog uses responsive presentation (${wide() ? "dialog" : "sheet"})`,
    )
    check(pg() === "home", "opening guided setup from Home stays on Home tab")

    // 2. Preset selection pre-fills name, format, and base URL while keeping the API key field focused.
    const nameInput = () =>
      setupModal()!.querySelector<HTMLInputElement>(`input[placeholder="${t("providers.nameExample")}"]`)!
    const keyInput = () =>
      setupModal()!.querySelector<HTMLInputElement>(`input[placeholder="${t("providers.enterKey")}"]`)!
    const urlInput = () =>
      setupModal()!.querySelector<HTMLInputElement>(`input[placeholder="${t("providers.baseUrlExample")}"]`)!

    check(
      nameInput().value === "OpenAI" && urlInput().value === "https://api.openai.com",
      "default OpenAI preset pre-fills name and base URL",
    )
    buttonWithText(setupModal()!, "Anthropic")?.click()
    await until(() => nameInput().value === "Anthropic" && urlInput().value === "https://api.anthropic.com")
    await until(() => document.activeElement === keyInput())
    check(document.activeElement === keyInput(), "selecting Anthropic preset keeps API key field focused")

    buttonWithText(setupModal()!, "Gemini")?.click()
    await until(
      () => nameInput().value === "Gemini" && urlInput().value === "https://generativelanguage.googleapis.com",
    )
    await until(() => document.activeElement === keyInput())
    check(document.activeElement === keyInput(), "selecting Gemini preset keeps API key field focused")

    buttonWithText(setupModal()!, t("providers.presetCustom"))?.click()
    await until(() => nameInput().value === "" && urlInput().value === "")
    await closeSetup()

    // 3. Card screen zero-provider warning badge shows Set up provider and opens guided setup without leaving Card.
    setViewMode("card")
    await quiet()
    const cardSetupBtn = buttonWithText(document, t("app.goProviders"))
    check(cardSetupBtn !== undefined, "Card warning badge shows Set up provider with zero providers")
    cardSetupBtn?.click()
    check(await until(() => setupModal() !== null), "Card badge opens guided setup dialog directly")
    await closeSetup()

    // 4. Story composer tray & no-model stage failure show Set up provider and open guided setup directly.
    setViewMode("story")
    await quiet()
    const storyTrayBtn = document.querySelector<HTMLButtonElement>(".composer button.setup")
    check(
      storyTrayBtn?.textContent?.trim() === t("app.goProviders"),
      "Story composer tray shows Set up provider with zero providers",
    )
    storyTrayBtn?.click()
    check(await until(() => setupModal() !== null), "Story composer tray opens guided setup dialog")
    await closeSetup()

    const failBtn = document.querySelector<HTMLButtonElement>(".stage-fail-probe button.go")
    check(
      failBtn?.textContent?.trim() === t("app.goProviders"),
      "no-model stage failure shows Set up provider with zero providers",
    )
    failBtn?.click()
    check(await until(() => setupModal() !== null), "no-model stage failure opens guided setup dialog")
    await closeSetup()

    // 5. Providers empty state launches guided setup and preserves custom provider creation.
    setViewMode("providers")
    await quiet()
    const guidedBtn = buttonWithText(document, t("providers.guidedSetup"))
    const customBtn = buttonWithText(document, t("providers.addCustom"))
    check(
      guidedBtn !== undefined && customBtn !== undefined,
      "Providers empty state offers both Guided setup and Add custom provider",
    )

    // 6. Model sync failure fallback: Retry + manual model ID entry completes task assignment in the same dialog.
    failListModels = true
    listCalls = 0
    guidedBtn?.click()
    check(await until(() => setupModal() !== null), "Providers empty state launches guided setup dialog")
    await quiet()

    buttonWithText(setupModal()!, t("providers.presetCustom"))?.click()
    await quiet()
    setFieldValue(nameInput(), "Local Proxy")
    setFieldValue(keyInput(), "sk-local-test")
    setFieldValue(urlInput(), "https://proxy.example.com")
    await quiet()
    buttonWithText(setupModal()!, t("providers.continue"))?.click()

    check(
      await until(() => buttonWithText(setupModal()!, t("common.retry")) !== undefined),
      "failed listModels shows inline load failure and Retry button",
    )
    check(
      !setupModal()!.textContent?.includes("upstream unavailable"),
      "load failure does not leak raw Error.message text",
    )
    const callsBeforeRetry = listCalls
    buttonWithText(setupModal()!, t("common.retry"))?.click()
    check(await until(() => listCalls > callsBeforeRetry), "clicking Retry calls listModels again")
    await quiet()

    const manualInput = setupModal()!.querySelector<HTMLInputElement>(`input[aria-label="${t("models.modelId")}"]`)!
    setFieldValue(manualInput, "custom-narrator-v1")
    await quiet()
    buttonWithText(setupModal()!, t("models.addModel"))?.click()
    await quiet()

    const finishManualBtn = setupModal()!.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!
    check(!finishManualBtn.disabled, "adding a manual model enables Save & assign button")
    finishManualBtn.click()
    check(await until(() => setupModal() === null), "confirming manual model saves and closes guided setup dialog")
    await quiet()

    check(
      storedProviders.some((p) => p.name === "Local Proxy" && p.models.some((m) => m.id === "custom-narrator-v1")),
      "manual model ID was saved onto the new provider",
    )
    check(
      writes.includes("POST /agents/batch"),
      "confirming guided setup calls batch agent assignment (POST /agents/batch)",
    )
    check(
      document.body.textContent?.includes(t("agents.modelsSet")) &&
        document.body.textContent?.includes(t("common.undo")),
      "batch assignment shows the existing undo toast from saveModels",
    )

    // 7. Home hides Setup provider card once an enabled provider has models.
    setViewMode("home")
    await quiet()
    check(
      buttonWithText(document.querySelector(".home-first")!, t("app.goProviders")) === undefined,
      "Home .home-first hides Setup provider card once a model is available",
    )

    // 8. Reset providers/agents to test fetched model list + search filtering + multi-select.
    storedProviders = []
    registry.set(providers, [])
    const freshHost = rolesHost({}, BUILTIN_AGENTS, PAGES, [])
    registry.set(agents, freshHost.list())
    failListModels = false
    remoteListed = [
      { id: ModelId.make("gpt-4.1") },
      { id: ModelId.make("gpt-4.1-mini") },
      { id: ModelId.make("o4-mini") },
    ]
    await quiet()

    const homeSetupAgain = buttonWithText(document.querySelector(".home-first")!, t("app.goProviders"))
    check(homeSetupAgain !== undefined, "Home shows Setup provider card again when providers are cleared")
    homeSetupAgain?.click()
    await until(() => setupModal() !== null)
    await quiet()

    setFieldValue(keyInput(), "sk-openai-test")
    buttonWithText(setupModal()!, t("providers.continue"))?.click()
    check(
      await until(() => setupModal()?.querySelectorAll(".checkbox").length === 3),
      "step two renders fetched model list",
    )
    const searchBox = setupModal()!.querySelector<HTMLInputElement>(
      `input[aria-label="${t("providers.searchModelsLabel")}"]`,
    )!
    setFieldValue(searchBox, "o4-mini")
    await until(() => setupModal()?.querySelectorAll(".checkbox").length === 1)
    setupModal()!.querySelector<HTMLElement>(".checkbox")?.click()
    await quiet()

    setupModal()!.querySelector<HTMLButtonElement>(".modal-foot .btn.primary")!.click()
    check(await until(() => setupModal() === null), "confirming fetched models completes guided setup")
    await quiet()
    check(
      storedProviders.some((p) => p.models.length === 2),
      "both initial and searched models were added to the provider",
    )

    // 9. When an enabled provider has models but narrate is unset, Card / Story composer / no-model route to Agents.
    registry.set(agents, freshHost.list())
    await quiet()
    setViewMode("card")
    await quiet()
    const cardChooseBtn = buttonWithText(document, t("app.chooseModel"))
    check(cardChooseBtn !== undefined, "Card shows Choose a model when a provider has models but narrate is unset")

    setViewMode("story")
    await quiet()
    const composerChooseBtn = document.querySelector<HTMLButtonElement>(".composer button.setup")
    const failChooseBtn = document.querySelector<HTMLButtonElement>(".stage-fail-probe button.go")
    check(
      composerChooseBtn?.textContent?.trim() === t("app.chooseModel") &&
        failChooseBtn?.textContent?.trim() === t("app.chooseModel"),
      "Story composer and no-model failure show Choose a model when selectable models exist",
    )
    composerChooseBtn?.click()
    check(
      await until(() => registry.get(section) === "agents" && registry.get(pickedAtom).agents === NARRATOR),
      "clicking Choose a model routes directly to Settings -> Agents (Narrator)",
    )
  },
  { snapshot: () => writes },
)
