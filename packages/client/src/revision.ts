// A landed line revised in the composer, for the story (composition.ts) and the free chat (chat-lines.ts) alike. Editing:
// the box holds the line, and `revising` the turn it is of and the draft it displaced; nothing but sending it, giving it
// up or its turn's deletion ends that, wherever the head goes meanwhile. Sent: both leave the desk with the request
// (`takeOff`), so what is typed next is a new line. Over: a node landed, and the displaced draft comes back (`land`); or
// none did, and the revision comes back as it was (`refuse`). Words typed since are never written over.
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Log } from "@effect-tavern/runtime/src/log.ts"
import { t } from "./i18n.ts"

export interface Revision<D> {
  readonly node: NodeId
  readonly field: "text" | "note"
  /** The unsent draft the revised line displaced. */
  readonly previous: D
}
export interface Desk<D> {
  readonly box: D
  readonly revising: Revision<D> | null
}
/** What a request took from the desk, until it is over. */
export interface Sent<D> {
  readonly line: D
  readonly revising: Revision<D> | null
}

/** Another turn's line taken up while one is revised keeps the draft the first displaced. */
export const open = <D>(desk: Desk<D>, node: NodeId, field: "text" | "note", line: D): Desk<D> => ({
  box: line,
  revising: { node, field, previous: desk.revising?.previous ?? desk.box },
})
export const cancel = <D>(desk: Desk<D>): Desk<D> =>
  desk.revising ? { box: desk.revising.previous, revising: null } : desk

const idle = <D>(desk: Desk<D>, empty: (d: D) => boolean): boolean => !desk.revising && empty(desk.box)
export const land = <D>(desk: Desk<D>, sent: Sent<D>, empty: (d: D) => boolean): Desk<D> =>
  sent.revising && idle(desk, empty) ? { box: sent.revising.previous, revising: null } : desk
export const refuse = <D>(desk: Desk<D>, sent: Sent<D>, empty: (d: D) => boolean): Desk<D> =>
  idle(desk, empty) ? { box: sent.line, revising: sent.revising } : desk

/** The revised turn as the strip names it: its place on its own line, on or off the one being read. */
export const revisedTurn = <T extends { readonly id: NodeId; readonly parent: NodeId | null }>(
  log: Log<T>,
  id: NodeId,
): { readonly name: string; readonly place: number } => {
  let place = 0
  for (let n = log.nodes.get(id); n; n = n.parent === null ? undefined : log.nodes.get(n.parent)) place++
  return { name: t("common.turnN", { n: place }), place: place - 1 }
}
