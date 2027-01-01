// What each milestone is called where only one can be meant: its name alone, its time where another has that name, and
// its place among those still alike after that, the one kept first being the first.
import type { NamedAnchor } from "@effect-tavern/runtime/src/storage.ts"
import { formatTime } from "./clock.ts"

export interface MilestoneName {
  /** Its name for a key and a question: no two in one list are the same. */
  readonly called: string
  /** Its place among those its name and its time do not tell apart, from the second on. */
  readonly nth?: number
}
const spoken = (s: string) => s.replace(/\s+/g, " ").trim()

export const milestoneNames = (anchors: readonly NamedAnchor[]): ReadonlyMap<string, MilestoneName> => {
  const named = new Map<string, number>()
  for (const { name } of anchors) named.set(spoken(name), (named.get(spoken(name)) ?? 0) + 1)
  const taken = new Set<string>()
  const names = new Map<string, MilestoneName>()
  // the list is the newest first; the place of one kept stays as others are kept after it
  for (const { id, name, createdAt } of anchors.toReversed()) {
    const time = formatTime(createdAt)
    const plain = named.get(spoken(name))! > 1 && spoken(name) !== time ? `${spoken(name)} · ${time}` : spoken(name)
    let [called, nth] = [plain, 1]
    while (taken.has(called)) called = `${plain} #${++nth}`
    taken.add(called)
    names.set(id, { called, ...(nth > 1 && { nth }) })
  }
  return names
}
/** One kept, at the head of its list; the list may have been read with it already. */
export const withMilestone = (all: readonly NamedAnchor[], anchor: NamedAnchor): readonly NamedAnchor[] =>
  all.some((a) => a.id === anchor.id) ? all : [anchor, ...all]
