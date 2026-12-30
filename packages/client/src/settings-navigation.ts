import { createSignal } from "solid-js"
import * as Atom from "./atom.ts"
import { closable } from "./back.ts"
import { openSource } from "./pages.ts"
import { page } from "./tab-state.ts"
import { registry } from "./atom.ts"
import { wide } from "./viewport.ts"

export type Section =
  | "providers"
  | "agents"
  | "templates"
  | "mcp"
  | "personas"
  | "packs"
  | "cards"
  | "appearance"
  | "general"
export const SECTION_GROUPS: readonly (readonly Section[])[] = [
  ["providers", "agents", "templates", "mcp"],
  ["personas", "packs", "cards"],
  ["appearance", "general"],
]
export const isSinglePane = (s: Section): boolean => s === "appearance" || s === "general"
/** The section shown: written by every way in, so the settings layer moves to the section asked for. */
export const section = Atom.make<Section>("providers").pipe(Atom.keepAlive)
export type SettingsPane = "nav" | "list" | "detail"
export const [pane, setPane] = createSignal<SettingsPane>("list")
/** True when Settings opened via the mobile category index (`openSettings()` with no target section). */
const [fromNav, setFromNav] = createSignal(false)
export { fromNav }
// Under 72rem the settings follow List-Detail (nav -> list -> detail, or nav -> detail for single-pane sections),
// so system Back steps out one level at a time before closing the settings layer (back.ts).
// Direct deep links (`openSettings("general")`, `openSettings("agents", id)`) skip "nav" so Back returns straight
// to the originating page once the target is left.
// A link followed inside the settings (`moveTo`) is a step of its own: Back leaves where it landed for the record it was
// followed from.
/** A place a link was followed from, and the pane the link opened. */
interface Followed {
  readonly at: Section
  readonly id: string | undefined
  readonly pane: SettingsPane
  readonly opened: SettingsPane
}
const [trail, setTrail] = createSignal<readonly Followed[]>([])
/** Whether a detail lies over its section's list, not over the page a link was followed from. */
const overList = (at: Section, shown: SettingsPane, opened: SettingsPane | undefined) =>
  shown === "detail" && !isSinglePane(at) && opened !== "detail"
const steps = () => {
  if (wide() || pane() === "nav") return 0
  const links = trail()
  const lists = [...links, { at: section(), pane: pane() }].filter((p, i) =>
    overList(p.at, p.pane, links[i - 1]?.opened),
  )
  return lists.length + links.length + (fromNav() ? 1 : 0)
}
/** Whether a step out goes back along a link, rather than to the section's list. */
export const followed = () => !!trail().length && !overList(section(), pane(), trail().at(-1)!.opened)
/** One step out of what is shown; false with nothing in the settings to step out to. The desktop shows list and detail
 *  at once, and its navigation is always there. */
export const stepOut = (): boolean => {
  const from = trail().at(-1)
  if (wide() || overList(section(), pane(), from?.opened)) setPane("list")
  else if (from) {
    setTrail(trail().slice(0, -1))
    registry.set(section, from.at)
    registry.update(pickedAtom, (p) => ({ ...p, [from.at]: from.id ?? "" }))
    setPane(from.pane)
  } else if (fromNav() && pane() !== "nav") setPane("nav")
  else return false
  return true
}
const offDetail = closable({ steps: () => (page() === "settings" ? steps() : 0), close: () => void stepOut() })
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
/** The task each role's page last showed, by role: a link names one, and a way back finds it as it was left. */
export const taskAtom = Atom.make<Readonly<Record<string, string>>>({}).pipe(Atom.keepAlive)
export const pickTask = (role: string, work: string) => registry.update(taskAtom, (p) => ({ ...p, [role]: work }))
/** Open the settings layer. Without a target section, desktop lands on the last visited section (default 模型服务)
 *  and mobile lands on the category index; with a section (and optional record `id`), both open directly on that
 *  destination so Back returns to the caller. A role's link may name the task its page shows, a pack's the entry. */
export function openSettings(at?: Section, id?: string): void
export function openSettings(at: "agents", id: string, work: string): void
export function openSettings(at: "packs", id: string, target?: PackTarget): void
export function openSettings(at?: Section, id?: string, target?: PackTarget | string) {
  const dest: Section = at ?? registry.get(section)
  if (id && typeof target === "string") pickTask(id, target)
  pendingPackTarget = dest === "packs" && id && typeof target === "object" ? { ...target, id } : undefined
  if (pendingPackTarget) bumpPackNavigation((n) => n + 1)
  const toNav = !at && !wide()
  setFromNav(toNav)
  setTrail([])
  setPane(toNav ? "nav" : id || isSinglePane(dest) ? "detail" : "list")
  registry.set(section, dest)
  if (id) registry.update(pickedAtom, (p) => ({ ...p, [dest]: id }))
  openSource("settings")
}
/** A link inside the settings to another section, a record of it picked when named. Back returns to where it was
 *  followed from. */
export const moveTo = (at: Section, id?: string) => {
  const from = registry.get(section)
  const opened = id || isSinglePane(at) ? "detail" : "list"
  const left = { at: from, id: registry.get(pickedAtom)[from], pane: pane(), opened } as const
  setTrail((links) => [...links, left])
  show(at, id)
}
/** A section picked in the settings' own navigation: the links followed before it are done with. */
export const pickSection = (at: Section) => {
  setTrail([])
  show(at)
}
const show = (at: Section, id?: string) => {
  registry.set(section, at)
  if (id) registry.update(pickedAtom, (p) => ({ ...p, [at]: id }))
  setPane(id || isSinglePane(at) ? "detail" : "list")
}
