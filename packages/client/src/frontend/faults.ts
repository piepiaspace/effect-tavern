// What goes wrong inside a card's views: an error its script threw, a name it asked the host for that the card does not
// have, a script that would not compile. The view is sealed off, so without this nothing outside it would say so. Held by
// the frame that reported it and gone with it: a document written again starts clean.
import type { FrontendDiagnostic } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import * as Atom from "../atom.ts"
import { registry } from "../atom.ts"

export interface Fault {
  /** The view's name as the card gives it. */
  readonly view: string
  readonly message: string
  readonly line?: number
  readonly stack?: string
}
/** A view that fails on every frame says the same few things: each once, and no more than this many. */
const KEPT = 20

const byFrame = Atom.make<ReadonlyMap<symbol, readonly Fault[]>>(new Map()).pipe(Atom.keepAlive)
/** Every mounted view's faults, a view's own together, the first first. */
export const faults = Atom.make((get): readonly Fault[] => [...get(byFrame).values()].flat())

export const reportFault = (frame: symbol, view: string, d: FrontendDiagnostic): void => {
  if (d.kind === "console") return
  const fault: Fault = {
    view,
    message: d.message,
    ...(d.kind === "runtime-error" && d.line !== undefined && { line: d.line }),
    ...(d.kind === "runtime-error" && d.stack !== undefined && { stack: d.stack }),
  }
  const held = registry.get(byFrame).get(frame) ?? []
  if (held.length >= KEPT || held.some((f) => f.message === fault.message && f.line === fault.line)) return
  registry.set(byFrame, new Map(registry.get(byFrame)).set(frame, [...held, fault]))
}
/** All put away; what fails from here is listed anew. */
export const dismissFaults = (): void => registry.set(byFrame, new Map())
export const clearFaults = (frame: symbol): void => {
  if (!registry.get(byFrame).has(frame)) return
  const next = new Map(registry.get(byFrame))
  next.delete(frame)
  registry.set(byFrame, next)
}
