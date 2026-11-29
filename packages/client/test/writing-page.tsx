import { render } from "@solidjs/web"
import { flush } from "solid-js"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { card, registry, tabs, page, activeOf } from "../src/store.ts"
import { t } from "../src/i18n.ts"
import { getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { WritingPage } from "../src/writing.tsx"
import { until, tracked } from "./settle.ts"
import "../src/app.css"

const failures: string[] = []
const post = globalThis.fetch
const local: Local = {
  id: "local",
  name: "Blank",
  card: "blank",
  mounts: ["words"],
  entries: [
    {
      id: "extra",
      at: "tail",
      activation: "always",
      access: { model: true, player: false },
      residency: "window",
      text: "private supplement",
    },
  ],
}
const pack = {
  switches: { pov: "custom" as const, povText: "Pack perspective" },
  entries: [
    {
      id: "style-head",
      activation: "always" as const,
      access: { model: true, player: false },
      residency: "window" as const,
      text: "Opening for {{user}} and {{ally}}",
    },
    {
      id: "style-tail",
      at: "tail" as const,
      activation: "always" as const,
      access: { model: true, player: false },
      residency: "window" as const,
      text: "Closing",
    },
  ],
  id: "words",
  name: "Words",
}
const defaultPack: Layer = {
  id: "starter",
  name: "基础写作包",
  switches: { pov: "second", echo: true, agency: "strict" },
  products: [
    {
      id: "options",
      label: "行动选项",
      role: "theater",
      surface: "composer",
      shape: { kind: "list", max: 4 },
      on: true,
      text: "Options.",
    },
    {
      id: "notes",
      label: "事件摘要",
      role: "chronicle",
      shape: { kind: "text" },
      fold: "append",
      feed: true,
      on: false,
      text: "Notes.",
    },
    {
      id: "inner",
      label: "人物心声",
      role: "theater",
      surface: "theater",
      shape: { kind: "text" },
      on: false,
      text: "Inner.",
    },
  ],
}
const refresh = (row: Local) => {
  const { meta, ...projection } = cardView(
    {
      id: "blank",
      fiction: [],
      greetings: [],
      lore: [],
      guard: [],
      rules: { fields: [], actions: [] },
      views: [{ id: "hud", label: "状态栏", html: "<div>ok</div>" }],
    },
    {
      defaultPack,
      local: row,
      packs: [pack],
      persona: { name: "Test", text: "Default persona", yields: true },
    },
  )
  registry.set(card, {
    ...meta,
    ...projection,
    local: row,
    origin: { via: "workshop" },
    mounts: [pack],
    persona: null,
    personaChoice: "follow" as const,
    follows: null,
  })
}
refresh(local)
let saved = local
let pending: Promise<void> | undefined
globalThis.fetch = tracked(async (_, init) => {
  if (typeof init?.body !== "string") throw Error("Expected local row JSON")
  await pending
  saved = JSON.parse(init.body)
  refresh(saved)
  return Response.json(saved)
})
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)
async function run() {
  try {
    const root = document.getElementById("root")!
    const dispose = render(() => <WritingPage />, root)
    flush()
    if (
      !root.querySelector('input[aria-label="ally"]') ||
      root.querySelector(".name-chips")?.textContent?.includes("{{user}}")
    )
      throw Error("Only non-persona names should appear in the writing editor")
    const customPov = () => button(root, t("switches.povCustom"))!
    if (customPov().getAttribute("aria-pressed") !== "true") throw Error("Missing inherited custom perspective")
    customPov().click()
    if (!(await until(() => saved.switches?.pov === "second"))) throw Error("Inherited custom did not switch off")
    button(root, t("writing.allFollowCard"))!.click()
    if (!(await until(() => !saved.switches && customPov().getAttribute("aria-pressed") === "true")))
      throw Error("Reset did not restore the pack perspective")
    const perspective = root.querySelector<HTMLTextAreaElement>(".sw-custom-input")!
    perspective.value = "Edited perspective"
    perspective.dispatchEvent(new Event("change", { bubbles: true }))
    if (!(await until(() => saved.switches?.povText === "Edited perspective"))) throw Error("Missing local perspective")
    perspective.focus()
    for (const value of ["Edited perspective!", "Edited perspective"]) {
      perspective.value = value
      perspective.dispatchEvent(new InputEvent("input", { bubbles: true }))
    }
    perspective.blur()
    refresh(local)
    if (!(await until(() => perspective.value === "Pack perspective")))
      throw Error("Typing back to the original text hid the restored perspective")
    button(root, t("switches.povFirst"))!.click()
    if (!(await until(() => saved.switches?.pov === "first" && saved.switches.povText === undefined)))
      throw Error("Changing perspective kept the local custom text")
    const rightCol = root.querySelector<HTMLElement>(".wright")!
    const outputsSec = [...rightCol.querySelectorAll<HTMLElement>(".wsec")].find((sec) =>
      sec.querySelector("h3")?.textContent?.includes(t("writing.outputs")),
    )
    if (!outputsSec) throw Error("Missing outputs section header")
    const outputsCount = () => outputsSec.querySelector(".block-title .tag.mono")?.textContent?.trim()
    if (outputsCount() !== "1 / 3") throw Error(`Expected initial outputs count 1 / 3, got ${outputsCount()}`)
    if (outputsSec.textContent?.includes("状态栏")) throw Error("Card view leaked into product grid")
    const prodBody = outputsSec.querySelector<HTMLElement>(".prod-body")!
    const firstTile = outputsSec.querySelector<HTMLElement>(".prod-grid .prod-item")!
    if (firstTile.getBoundingClientRect().top < prodBody.getBoundingClientRect().top)
      throw Error("Top row of .prod-grid is clipped above .prod-body")
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="事件摘要"]')
    if (!toggle || toggle.disabled || toggle.getAttribute("aria-checked") !== "false")
      throw Error("Missing named, unchecked chronicle switch")
    toggle.click()
    if (!(await until(() => saved?.products?.some((p) => p.id === "notes" && p.on) && outputsCount() === "2 / 3")))
      throw Error("Enabling the chronicle did not save its patch or update outputs count")
    // Tapping Back without blurring an active field blurs it first so iOS WebKit commits onChange.
    const extraArea = root.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("switches.cardExtra")}"]`)!
    if (extraArea.value !== "private supplement") throw Error("Missing extra entry text")
    extraArea.focus()
    let blurredOnBack = false
    extraArea.addEventListener("blur", () => (blurredOnBack = true), { once: true })
    root.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.backToStory")}"]`)!.click()
    if (!blurredOnBack || document.activeElement === extraArea)
      throw Error("Back button did not blur the active WritingPage textarea")
    const gate = Promise.withResolvers<void>()
    pending = gate.promise
    const supplement = root.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("switches.cardExtra")}"]`)!
    supplement.value = "New writing for preview"
    supplement.dispatchEvent(new Event("change", { bubbles: true }))
    root.querySelector<HTMLButtonElement>(`button[aria-label="${t("promptTree.preview")}"]`)!.click()
    await Promise.resolve()
    if (registry.get(page) === "prompt-tree") throw Error("Writing preview opened before its local write settled")
    gate.resolve()
    if (!(await until(() => registry.get(page) === "prompt-tree"))) throw Error("Missing Writing preview")
    if (saved.entries?.find((e) => e.id === "extra")?.text !== "New writing for preview")
      throw Error("Extra entry did not persist under local.entries")
    const memory = getPromptTreeMemory(activeOf(registry.get(tabs)).id)
    if (!memory?.play || memory.nodeId !== null || memory.cardId !== "blank")
      throw Error("Missing pre-story player preview")
    dispose()
  } catch (e) {
    failures.push(String(e))
  }
  await post("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: [] }) })
}
void run()
