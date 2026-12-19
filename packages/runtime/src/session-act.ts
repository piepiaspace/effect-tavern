// A move through the card's code on a story (session-command.ts `act`): in place on the head, or read without a write (a
// view's `previewAct`, frontend/protocol.ts). One roll for both, on the session's compiled card and the head's state,
// under the seed the head draws next (turn-fold.ts `actSeed`), or the first turn's on an empty story.
import type { Schema } from "effect"
import { computeLogicAct, settledIn } from "./capabilities/world.ts"
import type { Derived } from "./derived.ts"
import type { PreviewActResult } from "./frontend/protocol.ts"
import type { NodeId } from "./ids.ts"
import type { Turn, TurnAmendment } from "./journal.ts"
import type { Log } from "./log.ts"
import type { Scene } from "./pipeline/scene.ts"
import { Rejected } from "./rejected.ts"
import type { LogicTrigger } from "./session-command.ts"
import type { Change } from "./session.ts"
import { applyPatch, type CompiledState } from "./state.ts"
import type { CompiledLogic } from "./state-check.ts"
import { actSeed } from "./turn-fold.ts"

/** What `previewAct` may set: the state it runs on and the seed it runs under, the head's unsaid. */
export interface PreviewGiven {
  readonly state?: Schema.Json
  readonly seed?: number
}

export const actsFor = (
  now: () => {
    readonly compiledState: CompiledState
    readonly derived: Derived
    readonly amend: Scene["amend"]
    readonly closeScene: Scene["closeScene"]
  },
  logicOf: () => CompiledLogic | undefined,
  log: () => Log<Turn>,
  chain: (id: NodeId | null) => readonly Turn[],
) => {
  /** The card's act at `at` (the story's start when null): on its state or the one given, under the seed it draws next
   *  or the one given. */
  const roll = (at: NodeId | null, action: LogicTrigger, given: PreviewGiven = {}) => {
    const S = now()
    const logic = logicOf()
    if (!logic?.hasAct) throw new Rejected({ message: "card.logic.act is not declared" })
    const actCount = (at === null ? 0 : (log().nodes.get(at)?.actCount ?? 0)) + 1
    const seed = given.seed ?? actSeed(at ?? log().next, actCount)
    const state = given.state ?? S.derived.at(chain(at)).state
    try {
      return { S, logic, actCount, seed, state, out: computeLogicAct(logic, S.compiledState, state, seed, action) }
    } catch (cause) {
      if (cause instanceof Rejected) throw cause
      throw new Rejected({ message: cause instanceof Error ? cause.message : String(cause) })
    }
  }
  return {
    /** A move through the card's code on the head node, in place (session-command.ts `act`). */
    act: (nodeId: NodeId, action: LogicTrigger): Change => {
      if (log().head !== nodeId) throw new Rejected({ message: "act requires the active branch head" })
      // the seed the node draws next, stored with the act and never drawn again
      const { S, actCount, seed, out } = roll(nodeId, action)
      const fact: TurnAmendment = {
        kind: "act",
        seed,
        type: action.type,
        ...(action.payload !== undefined && { payload: action.payload }),
        patches: out.patches,
        events: out.events,
        ...(out.narrative && { narrative: out.narrative }),
      }
      const patch = (cur: Turn) => S.closeScene({ ...cur, amendments: [...(cur.amendments ?? []), fact], actCount })
      return { invalidated: [], ...S.amend(nodeId, (cur) => ({ node: patch(cur), fold: true }))! }
    },
    /** The same move as `act` would make it now on the head (as the first turn's action, on an empty story), on its
     *  state or the one given: what it leaves, nothing written and no seed drawn. */
    previewAct: (action: LogicTrigger, given?: PreviewGiven): PreviewActResult => {
      const { S, logic, seed, state, out } = roll(log().head, action, given)
      return {
        ...settledIn({ compiled: S.compiledState, logic }, applyPatch(state, out.patches)),
        patches: out.patches,
        events: out.events,
        ...(out.narrative && { narrative: out.narrative }),
        seed,
      }
    },
  }
}
