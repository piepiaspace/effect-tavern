// A test's write that lands at once (a checkout, a drop, a field set, an act, a note, a laid node): the command's
// stream run here, its change given back and its refusal thrown as it is.
import { Cause, Effect, Exit, Stream } from "effect"
import type { Greeting } from "../src/card.ts"
import type { NodeId } from "../src/ids.ts"
import type { Transition } from "../src/pipeline/scene.ts"
import type { Change, Events, Session } from "../src/session.ts"

export const committed = (events: Events): Change => {
  const exit = Effect.runSyncExit(Stream.runLast(events))
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  const last = exit.value
  if (last._tag === "None" || last.value.kind !== "change") throw new Error("the command wrote nothing")
  const { kind: _, ...change } = last.value
  return change
}

/** An authored node laid under `parent` (a root when absent), no model asked: the story's past as a test builds it
 *  (perform.ts `Lay`). */
export const laid = (session: Session, greeting: Greeting, parent?: NodeId | null, transition?: Transition): Change =>
  committed(
    session.perform({
      kind: "lay",
      greeting,
      ...(parent !== undefined && { parent }),
      ...(transition && { transition }),
    }),
  )
