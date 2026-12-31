// consolidateDream: what the turns since the notes were last kept teach, kept as notes. The oldest of those turns within
// the request's ceiling are read, so a long stretch is kept over several calls; the delta stands on the last turn read
// (`anchor`). A change that cites a turn off the branch, or rewrites a note it did not read whole, is refused. A story's
// dream and an outside caller's are this one call (`dreamSlice`, `dreamOn`): the story hands in its engine and
// what its branch folds to, a caller JSON compiled here.
import { ExecutionMode } from "../plan.ts"
import { modelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Schema } from "effect"
import type { State as Paths } from "../cond.ts"
import { freshTurns, oldestTurns, planDream } from "../context-engine/dream.ts"
import type { ContextEngine } from "../context-engine/index.ts"
import { dreamForm, dreamStageDocument, dreamWorks } from "../context-engine/post-turn.ts"
import type { ContextEngineDeps } from "../context-engine/shared.ts"
import type { Notes } from "../context-engine/notes.ts"
import { NodeId } from "../ids.ts"
import type { Turn } from "../journal.ts"
import { Rejected } from "../rejected.ts"
import { compileState, StateSpec } from "../state.ts"
import { engineFor, historyPort } from "./engine.ts"
import { defineOp } from "../catalog/op.ts"
import { OffstageContext, offstageFor } from "./prompt.ts"
import { branchOf, NoteJson, NoteOpJson, notesOf, TranscriptTurn } from "./transcript.ts"

export const DreamInput = Schema.Struct({
  /** Unset, the notes decide: one request when every body fits, else a loop on a model with tools. */
  execution: Schema.optionalKey(ExecutionMode),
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

const ChronicleEntryJson = /* @__PURE__ */ (() =>
  Schema.Struct({
    text: Schema.String,
    turnRefs: Schema.Array(NodeId),
  }))()

export const DreamResult = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** The turn the delta stands on: the last one read. */
    anchor: NodeId,
    ops: Schema.Array(NoteOpJson),
    /** The bodies the upserts name, by hash. */
    bodies: Schema.Record(Schema.String, Schema.String),
    /** Validated chronological entries for the slice, when produced. */
    chronicle: Schema.optionalKey(Schema.Array(ChronicleEntryJson)),
    /** The changes left out, and why. */
    refused: Schema.Array(Schema.String),
  }))()
export type DreamResult = typeof DreamResult.Type

/** What a dream reads of a branch: its oldest fresh turns (after the last one `kept` says the notes cover, within the
 *  request's ceiling), the last of them its anchor, and the branch up to it. None when no turn is fresh. */
export const dreamSlice = (branch: readonly Turn[], kept?: (t: Turn) => boolean) => {
  const fresh = freshTurns(branch, kept)
  if (!fresh.length) return undefined
  const slice = oldestTurns(fresh)
  const anchor = slice.at(-1)!.id
  return { fresh: slice, anchor, path: branch.slice(0, branch.findIndex((t) => t.id === anchor) + 1) }
}
export type DreamSlice = NonNullable<ReturnType<typeof dreamSlice>>

/** Where a dream stands at its anchor: the scope its standing context reads, the state and what is derived from it
 *  (what the notes need not repeat), and the notes in force. */
export interface DreamScope {
  readonly execution?: ExecutionMode
  readonly pre: Paths
  readonly state: Schema.Json
  readonly derived: Readonly<Record<string, Schema.Json>>
  readonly notes: Notes
}

/** The dream over a slice: the delta its answer makes to the notes as they are `now` (by default, as it read them),
 *  every change judged alone. None when the work no longer `stands` once answered; a failure when every change was
 *  refused. */
export const dreamOn = (
  engine: Pick<ContextEngine, "runDream">,
  slice: DreamSlice,
  scope: DreamScope,
  after: { readonly stands?: () => boolean; readonly now?: () => Notes } = {},
) =>
  Effect.gen(function* () {
    const { path, fresh, anchor } = slice
    const { out, read } = yield* engine.runDream({ path, fresh, ...scope })
    if (after.stands && !after.stands()) return undefined
    const plan = planDream(path, { before: scope.notes, now: after.now?.() ?? scope.notes, read, fresh }, out)
    if (plan.refused.length && !plan.ops.length && !plan.chronicle.length)
      return yield* modelError(new Error(`nothing could be kept: ${plan.refused[0]}`))
    return { anchor, ...plan }
  })

/** The handles a caller's JSON compiles to: the slice its branch gives, what an engine over it is made of, where the
 *  dream stands. */
const compileDream = (input: DreamInput) =>
  Effect.gen(function* () {
    const slice = dreamSlice(branchOf(input.turns), (t) => input.since !== undefined && t.id <= input.since)
    if (!slice) return yield* new Rejected({ message: "no turn since the notes were last kept" })
    const { notes, bodies } = notesOf(input.notes ?? [])
    const compiledState = compileState(input.stateSpec)
    const state = input.state ?? compiledState.initial
    const derived = input.derived ?? {}
    const deps: Omit<ContextEngineDeps, "runCodeModeEffect"> = {
      compiledState,
      sources: {
        history: true,
        notes: input.notes !== undefined,
        state: input.state !== undefined || input.stateSpec !== undefined,
      },
      // the caller's standing context stands as it is: it is already the one at this state
      ask: (_state, line, ask) => offstageFor({ ...input.standingContext, input: line })(ask),
      evidence: historyPort(slice.path, bodies),
    }
    const scope: DreamScope = {
      execution: dreamForm(deps, { execution: input.execution, notes }),
      pre: { state, derived },
      state,
      derived,
      notes,
    }
    return { deps, slice, scope }
  })

/** What a compiler must know before a work is prepared: the form the caller's notes leave the dream, and the work its
 *  first request is once the dream is known to loop or not (post-turn.ts `dreamWorks`). */
export const dreamOpening = (input: DreamInput) =>
  Effect.map(compileDream(input), ({ deps, scope }) => ({
    execution: scope.execution,
    first: (loops: boolean) => dreamWorks(loops, () => dreamForm(deps, { notes: scope.notes }) === "direct")[0],
  }))

/** The first document the dream sends for a caller's JSON. */
export const dreamDocument = (input: DreamInput, codeMode: boolean) =>
  Effect.map(compileDream(input), ({ deps, slice, scope }) =>
    dreamStageDocument(deps)({ path: slice.path, fresh: slice.fresh, ...scope }, codeMode),
  )

export const consolidateDream = (input: DreamInput) =>
  Effect.gen(function* () {
    const { deps, slice, scope } = yield* compileDream(input)
    const engine = yield* engineFor(deps)
    const kept = yield* dreamOn(engine, slice, scope)
    return {
      anchor: kept!.anchor,
      ops: kept!.ops,
      bodies: Object.fromEntries(kept!.bodies),
      ...(kept!.chronicle.length && { chronicle: kept!.chronicle }),
      refused: kept!.refused,
    } satisfies DreamResult
  })

export const dreamOp = /* @__PURE__ */ defineOp({
  name: "dream",
  title: "Dream new notes",
  description:
    "Consolidate supplied turns into note operations and bodies. Returns the last turn as anchor and reasons for refused changes.",
  input: DreamInput,
  output: DreamResult,
  effects: { spendsModel: true },
  tier: "deferred",
  run: consolidateDream,
})
