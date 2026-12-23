// The player's next line: one draft travels through sending, revision, failure recovery and story switching. The
// composer holds it (`composition`); a turn's own line comes back into it to be revised, or when the turn did not
// become a node (`withdraw`).
import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { InvocationToken, PlayerCatalogItem, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { draft, type Id } from "./turn-state.ts"
export interface DraftModel {
  text: string
  note: string
  invocations: readonly InvocationToken[]
  noteOpen: boolean
}
export const emptyDraft = (): DraftModel => ({ text: "", note: "", invocations: [], noteOpen: false })
const hasDraft = (d: DraftModel): boolean => !!(d.text || d.note || d.invocations.length)
export const removeInvocation = (d: DraftModel, resourceId: string): DraftModel => ({
  ...d,
  invocations: d.invocations.filter((i) => i.resourceId !== resourceId),
})
export const addInvocation = (d: DraftModel, token: InvocationToken): DraftModel =>
  d.invocations.some((i) => i.resourceId === token.resourceId)
    ? d
    : {
        ...d,
        invocations: [...d.invocations, { resourceId: token.resourceId, title: token.title, source: token.source }],
      }
/** Native textarea keeps composition/selection semantics; tokens precede its first character. */
export const backspaceInvocation = (d: DraftModel, start: number, end: number, composing: boolean): DraftModel =>
  !composing && start === 0 && end === 0 && d.invocations.length ? { ...d, invocations: d.invocations.slice(0, -1) } : d

export const availableInvocations = (items: readonly PlayerCatalogItem[], selected: readonly InvocationToken[]) =>
  items.filter((item) => item.available && !selected.some((s) => s.resourceId === item.resourceId))

export const composition = Atom.make<DraftModel>(emptyDraft())
export const updateComposition = (patch: Partial<DraftModel>): void =>
  registry.update(composition, (d) => ({ ...d, ...patch }))
/** Daily input always lives in `input.text`; `note` is an optional per-turn direction on any card. */
const boxesOf = (i: Input): { text: string; note: string } => ({ text: i.text, note: i.note ?? "" })
export const inputOf = (text: string, note: string): Input => ({
  text,
  ...(note && { note }),
})
export type Revision = { node: Id; field: "text" | "note"; previous: DraftModel }
/** The player's own line back in the composer (Revise): which node and field, and the draft it displaced, restored on cancel. */
export const revising = Atom.make<Revision | null>(null)
export const isRevising = Atom.selector<Id>(() => revising()?.node ?? null)
/** The turn did not become a node: its line and note go back into their boxes (unless the reader has typed since). */
export const withdraw = (): void => {
  const d = registry.get(draft)
  if (!d?.fresh || hasDraft(registry.get(composition))) return
  const b = boxesOf(d.input)
  registry.set(composition, d.composition ?? { ...b, noteOpen: !!b.note, invocations: d.invocations ?? [] })
}
// Revise: the bubble puts the turn's input in the composer, line and note in their boxes (what was there is stashed,
// back on cancel); Send makes a new turn beside it (turn.ts `act`), Keep a sibling with the prose kept (`keep`).
// Revising ends when the node lands (story-events.ts `settle`), so a failed send puts the input back under the same revision.
export const revise = (n: Node, field: "text" | "note"): void => {
  const previous = registry.get(revising)?.previous ?? registry.get(composition)
  registry.set(revising, {
    node: n.id,
    field,
    previous,
  })
  const b = boxesOf(n.input)
  registry.set(composition, { ...b, noteOpen: !!b.note || field === "note", invocations: n.invocations })
}
/** The revised line landed: the draft it displaced is back in the box (unless the reader has typed since). */
export const landRevise = (): void => {
  const r = registry.get(revising)
  if (!r) return
  registry.set(revising, null)
  if (!hasDraft(registry.get(composition))) registry.set(composition, r.previous)
}
/** Revising given up: the line put back, the displaced draft restored. */
export const cancelRevise = (): void => {
  const r = registry.get(revising)
  if (!r) return
  registry.set(revising, null)
  registry.set(composition, r.previous)
}
