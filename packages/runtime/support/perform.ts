// A test's write that lands at once (a checkout, a drop, a field set, an act, a note): the command's stream run here,
// its change given back and its refusal thrown as it is.
import { Cause, Effect, Exit, Stream } from "effect"
import type { Change, Events } from "../src/session.ts"

export const committed = (events: Events): Change => {
  const exit = Effect.runSyncExit(Stream.runLast(events))
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  const last = exit.value
  if (last._tag === "None" || last.value.kind !== "change") throw new Error("the command wrote nothing")
  const { kind: _, ...change } = last.value
  return change
}
