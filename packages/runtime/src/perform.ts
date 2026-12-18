// A story's commands as one stream each (session-command.ts): the turns and stage runs stream as they go, every other
// command is one `change`.
import { Stream } from "effect"
import { unsignalled, type TurnSignal } from "./pipeline/signal.ts"
import { Rejected } from "./rejected.ts"
import { StaleRevision } from "./revision.ts"
import type { SessionCommand } from "./session-command.ts"
import type { Event, Events, Session } from "./session.ts"

/** One command, one stream, whatever its kind: the synchronous ones become a single `change` event. `signal`: the
 *  player's Stop and a running stage's skip (pipeline/signal.ts); none, nothing stops the run. A command that names a
 *  revision the story has moved past fails `StaleRevision` before anything runs (revision.ts). */
export const perform = (s: Session, a: SessionCommand, signal: TurnSignal = unsignalled()): Events =>
  Stream.suspend(() => {
    if (a.expectedRevision !== undefined && a.expectedRevision !== s.revision())
      return Stream.fail(new StaleRevision({ revision: s.revision() }))
    const node = "node" in a ? a.node : a.kind === "advance" ? a.parent : undefined
    if (node != null && !s.log.nodes.has(node)) return Stream.fail(new Rejected({ message: "no node " + node }))
    try {
      switch (a.kind) {
        case "advance":
          return s.advance(a, signal)
        case "greet":
          return s.begin(a, signal)
        case "checkout":
          return Stream.succeed<Event>({ kind: "change", ...s.checkout(a.node) })
        case "swipe":
          return s.swipe(a.node, signal)
        case "reword":
          return s.reword(a.node, a.note, signal)
        case "edit":
          return s.edit(a.node, a, signal)
        case "setNote":
          return Stream.succeed<Event>({ kind: "change", ...s.setNote(a.node, a) })
        case "forgetNote":
          return Stream.succeed<Event>({ kind: "change", ...s.forgetNote(a.node, a.key) })
        case "setField":
          return Stream.succeed<Event>({ kind: "change", ...s.setField(a.node, a.patches) })
        case "act":
          return Stream.succeed<Event>({ kind: "change", ...s.act(a.node, a.action) })
        case "runStage":
          return s.runStage(a, signal)
        case "skipStage":
          return s.skipStage(a.node, a.stage, signal)
      }
    } catch (cause) {
      if (cause instanceof Rejected) return Stream.fail(cause)
      throw cause
    }
  })
