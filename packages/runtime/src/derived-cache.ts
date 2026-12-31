import type { WindowBudget, WindowView } from "./budget.ts"
import { residentOn, type DeliverySnapshot, type Resource } from "./context.ts"
import { transcriptEpoch } from "./epoch.ts"
import { deliveredOn, type Turn } from "./journal.ts"
import type { Disclosure } from "./lore.ts"
import { projectModelTranscript, resolveDeterministicWindow } from "./projection.ts"

const EMPTY_TAIL = {} as Turn
const WINDOW_BUDGETS_KEPT = 8
const RESIDENT_STARTS_KEPT = 8

const samePath = (a: readonly Turn[], b: readonly Turn[]): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

const windowBudgetKey = (b: WindowBudget): string => `${b.ceiling ?? "null"}:${b.stride}:${b.from}`

/** The recent transcript's window at `path` (projection.ts `resolveDeterministicWindow`): a pure function of the path
 *  and the budget's ceiling, the one cut residency, a note's dormancy, a dream's exit, a story's view, a preview and
 *  the narrate call all stand on. `absolute`: where it starts on the path. */
const windowOn = (path: readonly Turn[], budget: WindowBudget) => {
  const ep = transcriptEpoch(path)
  const w = resolveDeterministicWindow(projectModelTranscript(path, ep), budget)
  const outside = w.cutAfter === undefined ? 0 : ep.findIndex((t) => t.id === w.cutAfter) + 1
  const view: WindowView = {
    budget,
    cut: { tokens: w.tokens, outside, ...(w.cutAfter !== undefined && { cutAfter: w.cutAfter }) },
  }
  return { view, entries: w.entries, absolute: path.length - ep.length + outside }
}
export type WindowResult = ReturnType<typeof windowOn>

export interface PathScanEntry {
  window(budget: WindowBudget): WindowResult
  delivered(extra?: readonly Disclosure[]): readonly Disclosure[]
  resident(start: number): readonly DeliverySnapshot[]
}

export const makePathScanCache = () => {
  const byTail = new WeakMap<Turn, { readonly path: readonly Turn[]; readonly entry: PathScanEntry }>()
  const makeEntry = (snapshot: readonly Turn[]): PathScanEntry => {
    const windows = new Map<string, WindowResult>()
    let baseDelivered: readonly Disclosure[] | undefined
    const residents = new Map<number, readonly DeliverySnapshot[]>()
    return {
      window: (budget) => {
        const k = windowBudgetKey(budget)
        const hit = windows.get(k)
        if (hit) return hit
        const out = windowOn(snapshot, budget)
        windows.set(k, out)
        for (const old of windows.keys()) {
          if (windows.size <= WINDOW_BUDGETS_KEPT) break
          windows.delete(old)
        }
        return out
      },
      delivered: (extra) => {
        baseDelivered ??= deliveredOn(snapshot)
        return extra?.length ? [...baseDelivered, ...extra] : baseDelivered
      },
      resident: (start) => {
        const hit = residents.get(start)
        if (hit) return hit
        const out = residentOn(snapshot, start)
        residents.set(start, out)
        for (const old of residents.keys()) {
          if (residents.size <= RESIDENT_STARTS_KEPT) break
          residents.delete(old)
        }
        return out
      },
    }
  }
  return (path: readonly Turn[]): PathScanEntry => {
    const tail = path.at(-1) ?? EMPTY_TAIL
    const hit = byTail.get(tail)
    if (hit && samePath(hit.path, path)) return hit.entry
    const snapshot = path.slice()
    const entry = makeEntry(snapshot)
    byTail.set(tail, { path: snapshot, entry })
    return entry
  }
}

export const makeResourceCache = () => {
  const tables = new WeakMap<
    object,
    WeakMap<object, WeakMap<object, WeakMap<Turn, { readonly path: readonly Turn[]; readonly resources: Resource[] }>>>
  >()
  return (
    loreObj: object,
    entriesObj: object,
    activeLoreObj: object,
    path: readonly Turn[],
    compute: () => Resource[],
  ): Resource[] => {
    let byEntries = tables.get(loreObj)
    if (!byEntries) tables.set(loreObj, (byEntries = new WeakMap()))
    let byActive = byEntries.get(entriesObj)
    if (!byActive) byEntries.set(entriesObj, (byActive = new WeakMap()))
    let byTail = byActive.get(activeLoreObj)
    if (!byTail) byActive.set(activeLoreObj, (byTail = new WeakMap()))
    const tail = path.at(-1) ?? EMPTY_TAIL
    const hit = byTail.get(tail)
    if (hit && samePath(hit.path, path)) return hit.resources
    const resources = compute()
    byTail.set(tail, { path: path.slice(), resources })
    return resources
  }
}
