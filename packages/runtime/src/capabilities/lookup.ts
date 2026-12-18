// Lookup: what a card gives the next turn to read, before anything is written. The lore the player invoked, what the
// gates offer at the state, and what the lookup model picks from the catalog and the notes; usable with no narration
// following it.
import { Context, Effect, Schema } from "effect"
import { assemble, prepareCard } from "../assembly.ts"
import { Card } from "../card.ts"
import { openTurn } from "../context-engine/pre-turn.ts"
import { derivedFor, makeTurnMemoCore } from "../derived.ts"
import { windowBudget } from "../budget.ts"
import { withLoreOffers } from "../lore-delivery.ts"
import { expandInput } from "../names.ts"
import { Rejected } from "../rejected.ts"
import { StageRecord } from "../stage-state.ts"
import { engineFor, historyPort } from "./engine.ts"
import { asCapabilityError, CapabilityError, CodeSandbox, ModelRouter, type ModelFailure } from "./env.ts"
import { Delivery, offstageOver, StoryRows, TurnInput } from "./prompt.ts"
import { routed, type RouteModels } from "./router.ts"
import { branchOf, NoteJson, notesOf, TranscriptTurn } from "./transcript.ts"

export const LookupInput = Schema.Struct({
  card: Card,
  rows: Schema.optionalKey(StoryRows),
  /** The history the turn follows, oldest first. */
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  /** The notes in force after the last of `turns`. */
  notes: Schema.optionalKey(Schema.Array(NoteJson)),
  input: TurnInput,
  seed: Schema.optionalKey(Schema.Int),
})
export type LookupInput = typeof LookupInput.Type

export const LookupOutput = Schema.Struct({
  /** What the turn reads, frozen at its revision. */
  deliveries: Schema.Array(Delivery),
  /** The lore layers disclosed by the reading. */
  disclosures: Schema.Array(Schema.Struct({ id: Schema.String, layer: Schema.Number })),
  /** The notes recalled for the turn, with their bodies. */
  recalledNotes: Schema.Array(Schema.Struct({ key: Schema.String, summary: Schema.String, text: Schema.String })),
  /** How the lookup went when it did not simply pass: a stage that failed is recorded here, never thrown. */
  /** The lookup stage's outcome when it degraded (failed, and the turn may go on without it). */
  stages: Schema.Struct({ lookup: Schema.optionalKey(StageRecord) }),
})
export type LookupOutput = typeof LookupOutput.Type

export const executeLookup = (input: LookupInput): Effect.Effect<LookupOutput, ModelFailure | Rejected, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const { logic: _logic, ...card } = input.card // the card's code shapes state on a story's settle, never a lookup
    const A = assemble(prepareCard(card, 0), input.rows ?? {})
    const path = branchOf(input.turns ?? [])
    const here = derivedFor(makeTurnMemoCore(), A, () => windowBudget()).at(path)
    const line = expandInput(input.input, A.resolved.names)
    const openState = here.state
    const resources = here.resources(openState)
    const resident = here.resident()
    const opened = openTurn(resources, resident, line)
    if ("invalid" in opened) return yield* new Rejected({ message: `${opened.invalid}: not invocable` })
    const { notes, bodies } = notesOf(input.notes ?? [])
    const engine = yield* engineFor({
      compiledState: A.prepared.state,
      ask: offstageOver(A, router.hat),
      evidence: historyPort(path, bodies),
    })
    const win = here.window()
    const anchor = path.at(-1)?.id ?? null
    const prepared = yield* engine.prepareTurn({
      path,
      anchorNodeId: anchor,
      seed: input.seed ?? (anchor === null ? 0 : anchor + 1),
      boundary: false,
      reused: false,
      recall: true,
      input: line,
      openState,
      pre: here.context(openState),
      resources,
      resident,
      notes,
      activeWindowIds: new Set(path.slice(win.absolute).map((t) => t.id)),
      deliveries: opened.deliveries,
      looked: opened.looked,
      runGate: (before) => here.gate({ state: openState, events: [], before }),
      applyOffers: (cur, offered) => withLoreOffers(cur, resident, A.lore.entries, offered),
    })
    if (!prepared) return { deliveries: opened.deliveries, disclosures: opened.looked, recalledNotes: [], stages: {} }
    return {
      deliveries: prepared.deliveries,
      disclosures: [...prepared.disclosures],
      recalledNotes: prepared.recalledNotes.flatMap((n) => {
        const text = prepared.recalledBodies.get(n.bodyHash)
        return text === undefined ? [] : [{ key: n.key, summary: n.summary, text }]
      }),
      stages: prepared.stages.lookup ? { lookup: prepared.stages.lookup } : {},
    }
  })

/** @effect-expect-leaking ModelRouter: the router is the run's (its reporting and its Stop), provided per call. */
export class LookupCapability extends Context.Service<
  LookupCapability,
  { readonly execute: (input: LookupInput) => Effect.Effect<LookupOutput, CapabilityError, ModelRouter> }
>()("tavern/LookupCapability") {
  static readonly live: LookupCapability["Service"] = {
    execute: (input) => executeLookup(input).pipe(Effect.mapError(asCapabilityError("lookup"))),
  }
}

/** Lookup on `models`; with a code sandbox, the lookup model may read the catalog in Code Mode. */
export const lookup = (
  input: LookupInput,
  models: RouteModels,
  sandbox?: CodeSandbox["Service"],
): Promise<LookupOutput> => Effect.runPromise(routed(LookupCapability.live.execute(input), models, sandbox))
