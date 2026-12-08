import { createSignal } from "solid-js"
import * as Atom from "./atom.ts"
import { closable } from "./back.ts"
import { openSource } from "./pages.ts"
import { page, registry } from "./store.ts"
import { wide } from "./viewport.ts"

export type Section = "providers" | "routing" | "templates" | "personas" | "packs" | "cards" | "appearance" | "general"
export const isSinglePane = (s: Section): boolean => s === "routing" || s === "appearance" || s === "general"
/** The section shown: written by every way in, so the settings layer moves to the section asked for. */
export const section = Atom.make<Section>("providers").pipe(Atom.keepAlive)
export const [pane, setPane] = createSignal<"list" | "detail">("list")
// Under 72rem the settings show one pane at a time (settings.css), so the system's back from a record's detail returns
// to the list before the page closes (back.ts). It counts only while the settings are the page on top: under another
// page the detail is not what a back steps out of. 路由 has no list to return to.
const offDetail = closable({
  steps: () => (page() === "settings" && !wide() && pane() === "detail" && !isSinglePane(section()) ? 1 : 0),
  close: () => setPane("list"),
})
import.meta.hot?.dispose(offDetail) // a hot reload registers the new module's own
export const pickedAtom = Atom.make<Partial<Record<Section, string>>>({}).pipe(Atom.keepAlive)
export type PackTab = "prompts" | "products" | "inputs" | "lexicon"
export type PackTarget = { tab: PackTab; itemId?: string }
let pendingPackTarget: (PackTarget & { id: string }) | undefined
const [packNavigation, bumpPackNavigation] = createSignal(0)
export { packNavigation }
export const takePackTarget = (id?: string) => {
  if (!pendingPackTarget || pendingPackTarget.id !== id) return
  const target = pendingPackTarget
  pendingPackTarget = undefined
  return target
}
/** The settings layer on a section, 模型服务 when none is named: a missing model opens it on 默认模型 (the draft's
 *  error, the card page); Back or Escape returns to the page that opened it. Optional `id` pre-selects a record. */
export const openSettings = (at: Section = "providers", id?: string, target?: PackTarget) => {
  pendingPackTarget = at === "packs" && id && target ? { ...target, id } : undefined
  if (pendingPackTarget) bumpPackNavigation((n) => n + 1)
  setPane(id ? "detail" : "list")
  registry.set(section, at)
  if (id) registry.update(pickedAtom, (p) => ({ ...p, [at]: id }))
  openSource("settings")
}
