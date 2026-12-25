// The player's next line: one draft travels through sending, revision, failure recovery and story switching. The
// composer holds it (`composition`); a turn's own line comes back into it to be revised, or when the turn did not
// become a node (`withdraw`).
import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { InvocationToken, PlayerCatalogItem, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import type { Queued } from "./prompt-draft.ts"
import { cancel, type Desk, land, open, refuse, type Revision, type Sent } from "./revision.ts"
import { joinTexts } from "./text-attachments.ts"
import { draft, type Id } from "./turn-state.ts"
export interface DraftModel {
  text: string
  note: string
  invocations: readonly InvocationToken[]
  attachments: readonly TextAttachment[]
  noteOpen: boolean
}
export const emptyDraft = (): DraftModel => ({ text: "", note: "", invocations: [], attachments: [], noteOpen: false })
export const hasDraft = (d: DraftModel): boolean => !!(d.text || d.note || d.invocations.length || d.attachments.length)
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
/** Backspace at the head of the line takes the last entry invoked, as the chips stand right before it. */
export const backspaceInvocation = (d: DraftModel, start: number, end: number, composing: boolean): DraftModel =>
  !composing && start === 0 && end === 0 && d.invocations.length ? { ...d, invocations: d.invocations.slice(0, -1) } : d

/** A line taken back (from the slot it waited in) before what was typed since. */
export const joinDrafts = (was: DraftModel, now: DraftModel): DraftModel => {
  const join = (a: string, b: string) => [a, b].filter(Boolean).join("\n\n")
  return now.invocations.reduce(addInvocation, {
    text: join(was.text, now.text),
    note: join(was.note, now.note),
    noteOpen: was.noteOpen || now.noteOpen,
    invocations: was.invocations,
    attachments: joinTexts(was.attachments, now.attachments),
  })
}

export const availableInvocations = (items: readonly PlayerCatalogItem[], selected: readonly InvocationToken[]) =>
  items.filter((item) => item.available && !selected.some((s) => s.resourceId === item.resourceId))

export const composition = Atom.make<DraftModel>(emptyDraft())
export const updateComposition = (patch: Partial<DraftModel>): void =>
  registry.update(composition, (d) => ({ ...d, ...patch }))
/** Daily input always lives in `input.text`; `note` is an optional per-turn direction on any card. */
const boxesOf = (i: Input) => ({ text: i.text, note: i.note ?? "", attachments: i.attachments ?? [] })
/** A turn's own input as the box holds it. */
export const boxOf = (n: Pick<Node, "input" | "invocations">): DraftModel => {
  const b = boxesOf(n.input)
  return { ...b, noteOpen: !!b.note, invocations: n.invocations }
}
/** What the box sends: the line and note trimmed, and what goes with them. */
export const inputOf = (d: DraftModel): Input => {
  const note = d.note.trim()
  return {
    text: d.text.trim(),
    ...(note && { note }),
    ...(d.attachments.length && { attachments: d.attachments }),
    ...(d.invocations.length && { invoke: d.invocations.map((i) => i.resourceId) }),
  }
}
/** The player's own line back in the composer (Revise): which node and field, and the draft it displaced. */
export const revising = Atom.make<Revision<DraftModel> | null>(null)
/** The story's next line, sent when the turn in flight lands (story-next.ts). */
export const queued = Atom.make<Queued<DraftModel> | null>(null)
export const parkNext = (): void => registry.update(queued, (q) => (q && !q.parked ? { ...q, parked: true } : q))
export const isRevising = Atom.selector<Id>(() => revising()?.node ?? null)

const empty = (d: DraftModel): boolean => !hasDraft(d)
const desk = (): Desk<DraftModel> => ({ box: registry.get(composition), revising: registry.get(revising) })
const setDesk = (d: Desk<DraftModel>): void => {
  registry.set(composition, d.box)
  registry.set(revising, d.revising)
}
/** The revision the open draft was sent with, taken out of it: it comes back to the desk once. */
const returned = (): Revision<DraftModel> | null => {
  const r = registry.get(draft)?.revision ?? null
  if (r) registry.update(draft, (d) => d && { ...d, revision: null })
  return r
}
/** The box and its revision leave with the request (turn.ts `start` keeps them on the draft). */
export const takeOff = (): Sent<DraftModel> => {
  const { box, revising } = desk()
  setDesk({ box: emptyDraft(), revising: null })
  return { line: box, revising }
}
/** The turn did not become a node: its line and note go back into their boxes, under the revision they were sent as.
 *  With other words in the box by then, a line that revised nothing waits in the slot instead. */
export const withdraw = (): void => {
  const d = registry.get(draft)
  if (!d?.fresh) return
  const b = boxesOf(d.input)
  const line = d.composition ?? { ...b, noteOpen: !!b.note, invocations: d.invocations ?? [] }
  const now = desk()
  const revising = returned()
  const back = refuse(now, { line, revising }, empty)
  if (back !== now) return setDesk(back)
  if (!revising && !registry.get(queued) && hasDraft(line)) registry.set(queued, { line, parked: true })
}
/** The sent line has its node: the draft a revision displaced is back in the box. */
export const landRevise = (): void => {
  const d = registry.get(draft)
  if (d?.revision) setDesk(land(desk(), { line: emptyDraft(), revising: returned() }, empty))
}
// Revise: the bubble puts the turn's input in the composer, line and note in their boxes; Send makes a new turn beside
// it (turn.ts `act`), Keep a sibling with the prose kept (`keep`).
export const revise = (n: Node, field: "text" | "note"): void => {
  const box = boxOf(n)
  setDesk(open(desk(), n.id, field, { ...box, noteOpen: box.noteOpen || field === "note" }))
}
/** Revising given up: the line put back, the displaced draft restored. */
export const cancelRevise = (): void => setDesk(cancel(desk()))
