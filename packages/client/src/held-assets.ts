// The assets put back to a snapshot or a milestone that their editors have not read again yet (checkpoint-control.tsx).
// An editor of one shows words the shelf no longer holds, or is about to stop holding, so it takes none: what was typed
// there would be written over by the read, or kept nowhere. Held from before the write leaves until the editor has read
// what came back, and past that read's failure, whoever is on the page by then.
import type { CheckpointStatus } from "@effect-tavern/runtime/src/api.ts"
import type { CheckpointKind } from "@effect-tavern/runtime/src/storage.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"

/** `writing` until its editor has read what the shelf answered; once that read failed, how the asset stands there. */
type Held = "writing" | CheckpointStatus
const table = Atom.make<Readonly<Record<string, Held>>>({}).pipe(Atom.keepAlive)
const keyOf = (kind: CheckpointKind, id: string) => `${kind}:${id}`

export const heldAsset = (kind: CheckpointKind, id: string | undefined): Held | undefined =>
  id === undefined ? undefined : table()[keyOf(kind, id)]
/** As it is this moment: a signal's read is one flush behind its write. */
export const heldNow = (kind: CheckpointKind, id: string): Held | undefined => registry.get(table)[keyOf(kind, id)]
/** An asset put back whose read failed; none while it is free, or its write or that read is still on its way. */
export const unreadAsset = (kind: CheckpointKind, id: string): CheckpointStatus | undefined => {
  const held = heldAsset(kind, id)
  return held === "writing" ? undefined : held
}
export const hold = (kind: CheckpointKind, id: string, held: Held): void =>
  registry.update(table, (all) => ({ ...all, [keyOf(kind, id)]: held }))
export const release = (kind: CheckpointKind, id: string): void =>
  registry.update(table, (all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== keyOf(kind, id))))
/** The editor has read the asset by a way of its own; a write still on its way holds it on. */
export const readAgain = (kind: CheckpointKind, id: string): void => {
  const held = heldNow(kind, id)
  if (held && held !== "writing") release(kind, id)
}
