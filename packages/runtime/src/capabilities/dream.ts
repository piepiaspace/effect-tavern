// consolidateDream: what the turns since the notes were last kept teach, kept as notes. The oldest of those turns within
// the request's ceiling are read, so a long stretch is kept over several calls; the delta stands on the last turn read
// (`anchor`). A change that cites a turn off the branch, or rewrites a note it did not read whole, is refused.
import { modelError } from "@effect-tavern/provider"
import { Context, Effect, Schema } from "effect"
import { freshTurns, oldestTurns, planDream } from "../context-engine/dream.ts"
import { NodeId } from "../ids.ts"
import { Rejected } from "../rejected.ts"
import { compileState, StateSpec } from "../state.ts"
import { engineFor, historyPort } from "./engine.ts"
import { asCapabilityError, CapabilityError, CodeSandbox, ModelRouter, type ModelFailure } from "./env.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { routed, type RouteModels } from "./router.ts"
import { branchOf, NoteJson, NoteOpJson, notesOf, TranscriptTurn } from "./transcript.ts"

export const DreamInput = Schema.Struct({
  /** The branch, oldest first, up to the newest turn there is. */
  turns: Schema.Array(TranscriptTurn),
  /** The last turn the notes already cover; none when absent. */
  since: Schema.optionalKey(Schema.Int),
  /** The notes in force at `since`. */
  notes: Schema.optionalKey(Schema.Array(NoteJson)),
  standingContext: Schema.optionalKey(OffstageContext),
  /** The world's state shape and its state now: what the notes need not repeat. */
  stateSpec: Schema.optionalKey(StateSpec),
  state: Schema.optionalKey(Schema.Json),
  derived: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
export type DreamInput = typeof DreamInput.Type

export const DreamResult = Schema.Struct({
  /** The turn the delta stands on: the last one read. */
  anchor: NodeId,
  ops: Schema.Array(NoteOpJson),
  /** The bodies the upserts name, by hash. */
  bodies: Schema.Record(Schema.String, Schema.String),
  /** The changes left out, and why. */
  refused: Schema.Array(Schema.String),
})
export type DreamResult = typeof DreamResult.Type

export const consolidateDream = (input: DreamInput): Effect.Effect<DreamResult, ModelFailure | Rejected, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const branch = branchOf(input.turns)
    const fresh = freshTurns(branch, (t) => input.since !== undefined && t.id <= input.since)
    if (!fresh.length) return yield* new Rejected({ message: "no turn since the notes were last kept" })
    const slice = oldestTurns(fresh)
    const anchor = slice.at(-1)!.id
    const path = branch.slice(0, branch.findIndex((t) => t.id === anchor) + 1)
    const { notes, bodies } = notesOf(input.notes ?? [])
    const compiledState = compileState(input.stateSpec)
    const engine = yield* engineFor({
      compiledState,
      ask: (_state, line, ask) => offstageFor({ ...input.standingContext, input: line }, router.hat)(ask),
      evidence: historyPort(path, bodies),
    })
    const { out, read } = yield* engine.runDream({
      path,
      pre: {},
      fresh: slice,
      notes,
      state: input.state ?? compiledState.initial,
      derived: input.derived ?? {},
    })
    const plan = planDream(path, { before: notes, now: notes, read }, out)
    if (plan.refused.length && !plan.ops.length)
      return yield* modelError(new Error(`no note could be kept: ${plan.refused[0]}`))
    return { anchor, ops: plan.ops, bodies: Object.fromEntries(plan.bodies), refused: plan.refused }
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class DreamCapability extends Context.Service<
  DreamCapability,
  { readonly execute: (input: DreamInput) => Effect.Effect<DreamResult, CapabilityError, ModelRouter> }
>()("tavern/DreamCapability") {
  static readonly live: DreamCapability["Service"] = {
    execute: (input) => consolidateDream(input).pipe(Effect.mapError(asCapabilityError("dream"))),
  }
}

/** A dream on `models`; with a code sandbox, the model reads the history and notes in Code Mode. */
export const dream = (input: DreamInput, models: RouteModels, sandbox?: CodeSandbox["Service"]): Promise<DreamResult> =>
  Effect.runPromise(routed(DreamCapability.live.execute(input), models, sandbox))
