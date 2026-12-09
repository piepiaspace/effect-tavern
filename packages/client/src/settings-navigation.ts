import { createSignal } from "solid-js"
import * as Atom from "./atom.ts"
import { closable } from "./back.ts"
import { openSource } from "./pages.ts"
import { page, registry } from "./store.ts"
import { wide } from "./viewport.ts"

export type Section = "providers" | "routing" | "templates" | "personas" | "packs" | "cards" | "appearance" | "general"
export const SECTION_GROUPS: readonly (readonly Section[])[] = [
  ["providers", "routing", "templates"],
  ["personas", "packs", "cards"],
  ["appearance", "general"],
]
export const isSinglePane = (s: Section): boolean => s === "routing" || s === "appearance" || s === "general"
/** The section shown: written by every way in, so the settings layer moves to the section asked for. */
export const section = Atom.make<Section>("providers").pipe(Atom.keepAlive)
let lastSection: Section = "providers"
export const setSection = (s: Section) => {
  lastSection = s
  registry.set(section, s)
}
export type SettingsPane = "nav" | "list" | "detail"
export const [pane, setPane] = createSignal<SettingsPane>("list")
/** True when Settings opened via the mobile category index (`openSettings()` with no target section). */
const [fromNav, setFromNav] = createSignal(false)
export { fromNav }
// Under 72rem the settings follow List-Detail (nav -> list -> detail, or nav -> detail for single-pane sections),
// so system Back steps out one level at a time before closing the settings layer (back.ts).
// Direct deep links (`openSettings("routing")`, `openSettings("providers", id)`) skip "nav" so Back returns straight
// to the originating page once the target is left.
const offDetail = closable({
  steps: () => {
    if (page() !== "settings" || wide()) return 0
    const p = pane()
    if (p === "nav") return 0
    const inSub = fromNav() ? 1 : 0
    const inDetail = p === "detail" && !isSinglePane(section()) ? 1 : 0
    return inSub + inDetail
  },
  close: () => {
    if (pane() === "detail" && !isSinglePane(section())) setPane("list")
    else setPane("nav")
  },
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
/** Open the settings layer. Without a target section, desktop lands on the last visited section (default 模型服务)
 *  and mobile lands on the category index; with a section (and optional record `id`), both open directly on that
 *  destination so Back returns to the caller. */
export const openSettings = (at?: Section, id?: string, target?: PackTarget) => {
  const dest: Section = at ?? lastSection
  if (at) lastSection = at
  pendingPackTarget = dest === "packs" && id && target ? { ...target, id } : undefined
  if (pendingPackTarget) bumpPackNavigation((n) => n + 1)
  const toNav = !at && !wide()
  setFromNav(toNav)
  setPane(toNav ? "nav" : id || isSinglePane(dest) ? "detail" : "list")
  registry.set(section, dest)
  if (id) registry.update(pickedAtom, (p) => ({ ...p, [dest]: id }))
  openSource("settings")
}
