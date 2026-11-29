import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { flush, Match, Switch } from "solid-js"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Layer, Local, LocalAssembly } from "@effect-tavern/runtime/src/layer.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { card, cards, locals, packs, registry, tabs, page, activeOf } from "../src/store.ts"
import { t } from "../src/i18n.ts"
import { getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { close } from "../src/pages.ts"
import { edit } from "../src/tabs.ts"
import { Settings } from "../src/settings.tsx"
import { ManuscriptPage } from "../src/workshop.tsx"
import { WritingPage } from "../src/writing.tsx"
import { defects, quiet, until, tracked } from "./settle.ts"
import "../src/app.css"

const post = globalThis.fetch
const bridge = installDiagnosticsBridge()
const failures: string[] = []
const cardAsset: Card = {
  id: "blank",
  title: "渡口",
  pov: "none",
  povText: "The card's own narration.",
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  rules: { fields: [], actions: [] },
  products: [
    { id: "locked", label: "舟上", role: "theater", shape: { kind: "text" }, text: "The card's own play.", on: true },
  ],
}
const base: Layer = {
  id: "base",
  name: "默认包",
  switches: { echo: true, agency: "strict" },
  switchSentences: { "pov.second": "Tell {{ally}}." },
  products: [
    {
      id: "inner",
      label: "旧心声",
      text: "Original inner voice.",
      role: "theater",
      shape: { kind: "text" },
      on: false,
    },
  ],
}
const extra: Layer = {
  id: "extra",
  name: "剧场包",
  products: [
    {
      id: "inner",
      label: "新心声",
      text: "A separate voice for {{ally}}.",
      role: "theater",
      shape: { kind: "text" },
      trigger: "demand",
    },
    { id: "locked", label: "别包的舟上", text: "Cannot replace card text.", role: "theater", shape: { kind: "text" } },
    { id: "partial", label: "缺正文" },
  ],
}
const library = [{ ...base, default: true }, extra]
const metadata = { id: "local", name: "渡口", card: "blank", persona: null, tags: ["原标签"] } as const
let saved: Local = { ...metadata, names: { ally: "Mae" } }
const writes: LocalAssembly[] = []
let pending: Promise<void> | undefined
const view = () => {
  const { meta, ...projection } = cardView(cardAsset, { defaultPack: base, packs: library, local: saved })
  return {
    ...meta,
    ...projection,
    local: saved,
    origin: { via: "file" as const },
    mounts: [],
    persona: null,
    personaChoice: "none" as const,
    follows: null,
  }
}
registry.set(card, view())
registry.set(cards, [view()])
registry.set(packs, library)
registry.set(locals, { blank: saved })
edit({ card: "blank", page: "writing", under: ["card"] })

globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname
  if (init?.method === "PUT" && path.endsWith("/cards/blank/local/assembly")) {
    await pending
    check(typeof init.body === "string", "Assembly body must be JSON")
    const assembly = JSON.parse(init.body) as LocalAssembly
    writes.push(assembly)
    saved = { ...metadata, ...assembly }
    return Response.json(saved)
  }
  if (init?.method && init.method !== "GET") throw Error("Unexpected mutation " + path)
  if (path.endsWith("/cards/blank/whole")) return Response.json({ card: cardAsset, rev: "1" })
  if (path.endsWith("/cards/blank")) return Response.json(view())
  if (path.endsWith("/packs")) return Response.json(library)
  if (path.endsWith("/cards")) return Response.json([view()])
  if (path.endsWith("/locals")) return Response.json({ blank: saved })
  if (path.includes("/checkpoints/")) return Response.json({ status: "clean", hash: "0".repeat(64), updatedAt: null })
  return Response.json([])
})
function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error(why)
}
const matching = (selector: string, text: string, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLButtonElement>(selector)].find((el) => el.textContent.includes(text))
const click = (selector: string, text: string) => {
  const control = matching(selector, text)
  check(control && !control.disabled, "Missing active " + text)
  control.focus()
  control.click()
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const inspect = async (selector: string, text: string) => {
  const before = writes.length
  click(selector, text)
  check(await until(dialog), "Inspection did not open")
  check(writes.length === before, "Reading a prompt changed the assembly")
}
const dismiss = async () => {
  click(".modal-foot button", t("common.close"))
  check(await until(() => !dialog()), "Dialog did not close")
}
const back = async () => {
  close()
  check(
    await until(
      () =>
        page() === "writing" && activeOf(registry.get(tabs)).card === cardAsset.id && document.querySelector(".wpage"),
    ),
    "Editor return lost the card",
  )
}
async function run() {
  bridge.begin()
  const dispose = render(
    () => (
      <div class="stage-card">
        <Switch>
          <Match when={page() === "writing"}>
            <WritingPage />
          </Match>
          <Match when={page() === "settings"}>
            <Settings />
          </Match>
          <Match when={page() === "manuscript"}>
            <ManuscriptPage />
          </Match>
        </Switch>
      </div>
    ),
    document.getElementById("root")!,
  )
  try {
    flush()
    const stage = document.querySelector<HTMLElement>(".stage-card")!
    stage.style.height = "760px"
    const sheet = document.querySelector<HTMLElement>(".wsheet")!
    for (const [width, columns] of [
      [390, 1],
      [1120, 2],
    ] as const) {
      stage.style.width = width + "px"
      check(getComputedStyle(sheet).gridTemplateColumns.split(" ").length === 1, "Assembly must read as one column")
      check(
        getComputedStyle(document.querySelector(".prod-grid")!).gridTemplateColumns.split(" ").length === columns,
        "Unexpected product columns at " + width + "px",
      )
      check(sheet.scrollWidth <= width, "Assembly overflow at " + width + "px")
    }
    stage.style.width = ""
    check(
      sheet.scrollWidth <= stage.clientWidth && document.documentElement.scrollWidth <= innerWidth,
      "Writing page is wider than the viewport",
    )
    check(
      matching(".pack-chip", extra.name)?.getAttribute("aria-pressed") === "false",
      "Unmounted pack marked as mounted",
    )
    check(document.querySelectorAll(".sw-card:disabled").length === 2, "Free narration lost its echo/agency protection")
    check(!document.querySelector(".wpage textarea,.whead .checkpoint-trigger"), "Obsolete local editor rendered")
    await inspect(".sw-sentence", cardAsset.povText!)
    click(".modal-foot button", t("writing.editCard"))
    check(
      await until(
        () => document.querySelector<HTMLTextAreaElement>(".workshop-pov-well textarea")?.value === cardAsset.povText,
      ),
      "Card source did not reach editable card POV",
    )
    await back()
    click(".sw-pills button", t("switches.povSecond"))
    check(
      await until(() => saved.switches?.pov === "second" && matching(".sw-sentence", "Tell Mae.")),
      "Pill did not select the expected expanded switch",
    )
    await inspect(".sw-sentence", "Tell Mae.")
    check(dialog()?.querySelector("details")?.textContent.includes("Tell {{ally}}."), "Missing source template")
    click(".modal-foot button", t("writing.editPack"))
    check(
      await until(() => document.activeElement?.getAttribute("data-pack-item") === "pov.second"),
      "Pack switch source did not focus its textarea",
    )
    await back()
    await inspect(".edit-product", "舟上")
    check(
      dialog()?.textContent.includes("The card's own play.") &&
        dialog()?.textContent.includes(t("writing.fromCard", { name: "渡口" })),
      "Card product body or owner missing",
    )
    check(!matching(".modal-foot button", t("writing.editCard")), "Card product links to an unavailable editor")
    await dismiss()
    check(
      document.activeElement === matching(".edit-product", "舟上"),
      "Closing the source lost its product button focus",
    )
    await inspect(".block-title button", t("packs.addTheater"))
    check(
      matching(".writing-pick", "别包的舟上")?.disabled &&
        matching(".writing-pick", "别包的舟上")?.textContent.includes(t("writing.cardDefines")),
      "Card lock missing from picker",
    )
    check(
      matching(".writing-pick", "旧心声")?.disabled &&
        matching(".writing-pick", "旧心声")?.textContent.includes(t("writing.alreadyActive")),
      "Inherited choice missing",
    )
    check(!matching(".writing-pick", "缺正文"), "Unresolvable partial patch offered as a product")
    check(
      matching(".writing-pick", "新心声")?.textContent.includes(t("writing.replaceFrom", { from: base.name })),
      "Missing collision source",
    )
    click(".writing-pick", "新心声")
    check(
      await until(() => matching(".writing-pick", "新心声")?.getAttribute("aria-pressed") === "true"),
      "Pin not selected",
    )
    check(
      !saved.mounts?.length && saved.products?.[0]?.fromPack === extra.id,
      "Pin mounted the pack or lost its address",
    )
    check(
      await until(() => matching(".writing-pick", "旧心声")?.textContent.includes(t("writing.restoreInherited"))),
      "The lower source was offered as another pin",
    )
    click(".writing-pick", "旧心声")
    check(
      await until(() => !saved.products?.length && matching(".writing-pick", "旧心声")?.disabled),
      "Restoring the original created a new pin",
    )
    click(".writing-pick", "新心声")
    check(await until(() => saved.products?.[0]?.fromPack === extra.id), "Reselect did not restore the pin")
    await dismiss()
    const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="新心声"]')
    check(toggle?.getAttribute("aria-checked") === "true", "Cross-pack switch has no accessible state")
    toggle.click()
    check(
      await until(() => saved.products?.[0]?.on === false && saved.products[0].fromPack === extra.id),
      "Toggle discarded the pinned owner",
    )
    await inspect(".edit-product", "新心声")
    check(
      dialog()?.querySelector(".writing-body")?.textContent === "A separate voice for Mae." &&
        dialog()?.querySelector("details")?.textContent.includes("A separate voice for {{ally}}.") &&
        dialog()?.textContent.includes(t("packs.onDemand")),
      "Wrong product body or trigger",
    )
    click(".modal-foot button", t("writing.editPack"))
    check(
      await until(
        () =>
          document.activeElement?.getAttribute("data-pack-item") === "inner" &&
          document.activeElement.textContent.includes("新心声"),
      ),
      "Product link did not focus the source pack product",
    )
    await back()
    await inspect(".edit-product", "新心声")
    click(".modal-foot button", t("writing.removeRef"))
    check(
      await until(() => !saved.products?.length && matching(".edit-product", "旧心声") && !dialog()),
      "Removing a reference did not restore the default pack",
    )
    click(".whead button", t("writing.resetAssembly"))
    check(
      await until(
        () =>
          Object.keys(writes.at(-1) ?? { pending: true }).length === 0 &&
          !matching(".whead button", t("writing.resetAssembly")),
      ),
      "Reset failed to send an empty assembly",
    )
    check(saved.persona === null && saved.tags?.[0] === "原标签", "Reset touched shelf metadata")
    const gate = Promise.withResolvers<void>()
    pending = gate.promise
    click(".sw-pills button", t("switches.povSecond"))
    document.querySelector<HTMLButtonElement>('button[aria-label="' + t("promptTree.preview") + '"]')!.click()
    await Promise.resolve()
    check(page() === "writing", "Preview did not wait for the pending edit")
    gate.resolve()
    check(await until(() => page() === "prompt-tree"), "Preview did not open")
    const memory = getPromptTreeMemory(activeOf(registry.get(tabs)).id)
    check(
      memory?.play && memory.cardId === "blank" && memory.nodeId === null,
      "Preview lost the card's pre-story state",
    )
    await quiet()
  } catch (error) {
    failures.push(String(error))
  } finally {
    dispose()
    for (const d of defects(bridge.end().diagnostics)) failures.push(d.code + " " + d.message)
    await post("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: [] }) })
  }
}
void run()
