// What the timeline read again says about an action whose stream was lost (turn.ts `reconnect`): a draft's turn landed
// when a node grew under the draft's parent that the timeline it was sent on did not hold; a draft-less action, when
// what it writes changed.
import type * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { SessionCommand } from "@effect-tavern/runtime/src/session.ts"
import { type Id, log } from "./turn-state.ts"
import { registry } from "./atom.ts"

/** A node under `parent` that `was` did not hold: a turn's own node, landed. */
export const grew = (was: L.Log<Node>, parent: Id | null): boolean =>
  [...registry.get(log).nodes.values()].some((n) => n.parent === parent && !was.nodes.has(n.id))
/** Whether the timeline read again shows a draft-less action done, against `was`, the timeline it was sent on. */
export const answered = (a: SessionCommand, was: L.Log<Node>): boolean => {
  const now = registry.get(log)
  const at = (l: L.Log<Node>) => ("node" in a && a.node !== null ? l.nodes.get(a.node) : undefined)
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)
  switch (a.kind) {
    case "runStage":
      if (a.stage === "narrate") return at(now)?.proseStatus !== at(was)?.proseStatus // narrated again in place
      if (at(now)?.stageRevision !== at(was)?.stageRevision) return true
      // a theater product: its answer kept on the node (asked again, a new answer); a record or a passage: its outcome
      if (a.stage === "theater" && a.product !== undefined)
        return !same(at(now)?.theater[a.product], at(was)?.theater[a.product])
      return !same(at(now)?.stages, at(was)?.stages)
    case "skipStage":
      return !same(at(now)?.stages, at(was)?.stages)
    case "checkout":
      return now.head !== was.head
    case "setField":
    case "amendAct":
      return !same(at(now), at(was))
    case "greet":
      return grew(was, null)
    default:
      return true // the others make a draft
  }
}
