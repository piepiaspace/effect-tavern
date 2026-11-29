import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { card, cards, locals, packs, registry } from "../src/store.ts"
import { t } from "../src/i18n.ts"
import { edit } from "../src/tabs.ts"
import { WritingPage } from "../src/writing.tsx"
import { defects, quiet, until, tracked } from "./settle.ts"
import "../src/app.css"

const post = globalThis.fetch
const bridge = installDiagnosticsBridge()
const failures: string[] = []
let asset: Card = {
  id: "blank",
  title: "渡口",
  fiction: [],
  greetings: [],
  guard: [],
  lore: [],
  rules: { fields: [], actions: [] },
  products: [
    { id: "notes", role: "chronicle", shape: { kind: "text" }, text: "Record events.", label: "记事", on: false },
  ],
}
const shared: Layer = {
  id: "starter",
  name: "基础包",
  entries: [{ id: "style", title: "转述", text: "Echo.", activation: "always" }],
}
let library = [shared]
let saved: Local = { id: "local", card: "blank", name: "渡口", persona: null, tags: ["原标签"] }
const view = () => {
  const pack = saved.pack === undefined ? library[0] : library.find((p) => p.id === saved.pack)
  const { meta, ...projection } = cardView(asset, { pack, local: saved })
  return {
    ...meta,
    ...projection,
    pack: pack?.id ?? null,
    local: saved,
    origin: { via: "file" as const },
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
let toggles = 0
globalThis.fetch = tracked(async (input, init) => {
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname.replace(/^.*?\/api/, "")
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
  if (init?.method === "PUT" && path === "/cards/blank/local/pack") saved = { ...saved, pack: body.pack }
  else if (init?.method === "PUT" && path === "/cards/blank/toggle") {
    check(body.kind === "products" && body.id === "notes", "card toggle targets author product")
    asset = { ...asset, products: asset.products!.map((p) => ({ ...p, on: body.enabled })) }
    toggles++
  } else if (init?.method === "POST" && path === "/packs/starter/fork") {
    check(body.card === "blank", "fork scoped to card")
    const copy = { ...shared, id: "copy", name: "独立副本" }
    library = [shared, copy]
    saved = { ...saved, pack: copy.id }
    return Response.json(copy)
  } else if (init?.method && init.method !== "GET") throw Error(path)
  if (path.endsWith("/whole")) return Response.json({ card: asset, rev: "1" })
  if (path.endsWith("/blank")) return Response.json(view())
  if (path === "/cards") return Response.json([view()])
  if (path === "/packs") return Response.json(library)
  if (path.includes("local")) return Response.json(saved)
  return Response.json([])
})
function check(ok: unknown, why: string): asserts ok {
  if (!ok) throw Error(why)
}
const button = (label: string, root: ParentNode = document) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent.trim() === label)
async function run() {
  bridge.begin()
  const dispose = render(() => <WritingPage />, document.getElementById("root")!)
  try {
    flush()
    check(await until(() => button("记事")), "card and selected pack appear")
    check(button("转述"), "shared pack entry visible")
    button("记事")!.click()
    check(
      await until(() => document.querySelector(".writing-body")?.textContent === "Record events."),
      "read source body",
    )
    check(!toggles, "inspecting made no writes")
    button(t("common.close"))!.click()
    await quiet()
    document.querySelector<HTMLElement>('.pack-row [aria-label="记事"]')!.click()
    check(await until(() => asset.products![0].on), "toggle writes the card")
    await quiet()
    button(t("writing.forkCard"))!.click()
    check(await until(() => button("独立副本")), "fork selects new pack on card")
    button("独立副本")!.click()
    check(await until(() => button(t("writing.noPack"))), "picker opens")
    button(t("writing.noPack"))!.click()
    check(await until(() => saved.pack === null && !button("转述")), "bare card drops only pack assets")
    check(button("记事") && saved.tags?.[0] === "原标签", "card asset and metadata survive")
    check(document.documentElement.scrollWidth <= innerWidth, "writing page fits viewport")
  } catch (e) {
    failures.push(String(e))
  } finally {
    dispose()
    for (const d of defects(bridge.end().diagnostics)) failures.push(d.code + " " + d.message)
    await post("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: [] }) })
  }
}
void run()
