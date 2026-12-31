// Lookup: what a card gives the next turn to read, before anything is written. The lore the player invoked, what the
// gates offer at the state the turn opens at, and what the lookup model picks from the catalog and the notes; usable
// with no narration following it. A story's lookup and an outside caller's are this one call (`lookupAt`): the story
// hands in its compiled handles (its derived view at the branch, its engine), a caller JSON compiled here.
import { ExecutionMode } from "../plan.ts"
import { Effect, Option, Schema } from "effect"
import { assemble, prepareCard } from "../assembly.ts"
import { requestedBudget, WindowRequest } from "../budget.ts"
import { Card, type Boundary } from "../card.ts"
import type { DeliverySnapshot } from "../context.ts"
import type { ContextEngine } from "../context-engine/index.ts"
import { LookupLeads } from "../context-engine/leads.ts"
import type { Notes } from "../context-engine/notes.ts"
import { recalledTurns } from "../context-engine/recalled-history.ts"
import { lookupStageDocument, openTurn, type PrepareTurnInput } from "../context-engine/pre-turn.ts"
import type { ContextEngineDeps } from "../context-engine/shared.ts"
import { derivedFor, makeTurnMemoCore, type Derived } from "../derived.ts"
import type { Input, Turn } from "../journal.ts"
import type { Disclosure } from "../lore.ts"
import { withLoreOffers } from "../lore-delivery.ts"
import { expandInput } from "../names.ts"
import { Rejected } from "../rejected.ts"
import type { PureInvoker } from "../state-check.ts"
import { StageRecord } from "../stage-state.ts"
import { engineFor, historyOf } from "./engine.ts"
import { CodeSandbox, tryCapability } from "./env.ts"
import { defineOp } from "../catalog/op.ts"
import { TurnInput } from "../prompt-input.ts"
import { Delivery, RecalledTurn, StoryRows } from "./narrate-request.ts"
import { offstageOver } from "./prompt.ts"
import { Disclosures, NoteJson, TranscriptTurn } from "./transcript.ts"

export const LookupInput = Schema.Struct({
  execution: Schema.optionalKey(ExecutionMode),
  /** Ordered suggestions for the lookup model. Never change permissions or replace an author's judge. */
  leads: Schema.optionalKey(LookupLeads),
  /** The card; its code (`logic`), when it has any, derives what the gates read, in the code sandbox the caller
   *  provides. */
  card: Card,
  rows: Schema.optionalKey(StoryRows),
  /** The history the turn follows, oldest first. */
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  /** The notes in force after the last of `turns`. */
  notes: Schema.optionalKey(Schema.Array(NoteJson)),
  /** The state the turn opens at (an act already run, the world as the caller keeps it); the card's starting state
   *  when absent. */
  state: Schema.optionalKey(Schema.Json),
  /** The events the turn opens with (its act's): what a gate's offer reads beside the state. */
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  input: TurnInput,
  /** What the turn's own steps told before its prose, already happened (an act's narrative, facts set down): recall
   *  reads the scene they leave, and a turn with no line still recalls when they bring a judged entry or a note back. */
  turnNarrative: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The turn's own prose when it already stands (set down by its caller, nothing to narrate): recall reads it as the
   *  scene the turn is, `turnNarrative` before it and the line beside it. */
  turnProse: Schema.optionalKey(Schema.String),
  /** The recent transcript's ceiling the turn stands under, as a story would cut it (budget.ts `WindowRequest`): what
   *  lore resident for the window still holds, and which notes have left it and may be recalled. Absent, no ceiling:
   *  the whole of `turns` is the window, and no note is dormant. */
  budget: Schema.optionalKey(WindowRequest),
  seed: Schema.optionalKey(Schema.Int),
})
export type LookupInput = typeof LookupInput.Type

export const LookupOutput = /* @__PURE__ */ (() =>
  Schema.Struct({
    /** What the turn reads, frozen at its revision. */
    deliveries: Schema.Array(Delivery),
    /** The lore layers disclosed by the reading. */
    disclosures: Disclosures,
    /** The notes recalled for the turn, with their bodies. */
    recalledNotes: Schema.Array(Schema.Struct({ key: Schema.String, summary: Schema.String, text: Schema.String })),
    /** The earlier turns handed over word for word, oldest first: only a loop that can read the history names any. */
    recalledHistory: Schema.Array(RecalledTurn),
    /** The lookup stage's outcome when it degraded (failed, and the turn may go on without it): recorded, never thrown. */
    stages: Schema.Struct({ lookup: Schema.optionalKey(StageRecord) }),
  }))()
export type LookupOutput = typeof LookupOutput.Type

/** A lookup over compiled handles: the engine it runs in, the card's derived view at the branch and its lore, the
 *  branch (its last turn the one the turn follows) and the notes in force there, and the turn: its seed, the boundary it
 *  opens on (no window; after a reset, no past), whether it recalls (the plan's `lookup`), its line, what its own steps
 *  told before its prose, its prose when its command set it down, the state and events it opens at, and what it already
 *  reads (what the player invoked, or a rerun's own). */
export interface LookupAt {
  readonly execution?: ExecutionMode
  readonly leads?: LookupInput["leads"]
  readonly engine: Pick<ContextEngine, "prepareTurn">
  readonly here: ReturnType<Derived["at"]>
  readonly entries: Parameters<typeof withLoreOffers>[2]
  readonly path: readonly Turn[]
  readonly notes: Notes
  readonly seed: number
  readonly boundary: Boundary | undefined
  readonly recall: boolean
  readonly input: Input
  readonly turnNarrative?: readonly string[]
  readonly turnProse?: string
  readonly state: Schema.Json
  readonly events: readonly string[]
  readonly deliveries: readonly DeliverySnapshot[]
  readonly looked: readonly Disclosure[]
}

const turnOf = (at: Omit<LookupAt, "engine">): PrepareTurnInput => {
  const { here, path, boundary, state, events } = at
  const resident = here.resident(boundary)
  return {
    path,
    anchorNodeId: path.at(-1)?.id ?? null,
    seed: at.seed,
    boundary,
    recall: at.recall,
    execution: at.execution,
    leads: at.leads,
    input: at.input,
    ...(at.turnNarrative?.length && { turnNarrative: at.turnNarrative }),
    ...(at.turnProse?.trim() && { turnProse: at.turnProse }),
    openState: state,
    pre: here.context(state),
    resources: here.resources(state),
    resident,
    notes: at.notes,
    chronicle: here.chronicle(boundary).entries,
    activeWindowIds: new Set(boundary ? [] : path.slice(here.window().absolute).map((t) => t.id)),
    deliveries: [...at.deliveries],
    looked: [...at.looked],
    runGate: (before) => here.gate({ state, events, before }),
    applyOffers: (cur, offered) => withLoreOffers(cur, resident, at.entries, offered),
  }
}

/** The lookup: what it delivers, the notes it recalls with their bodies, what it disclosed, its outcome. None when the
 *  run was stopped first. */
export const lookupAt = (at: LookupAt) => at.engine.prepareTurn(turnOf(at))

/** A caller's lookup compiled: all a lookup reads but its engine, and what the engine is made of. The document needs
 *  no more; only the run builds the engine. */
export type LookupRead = Omit<LookupAt, "engine"> & { readonly deps: Omit<ContextEngineDeps, "runCodeModeEffect"> }

/** The document the lookup sends when no decision model settles it first; none when it asks no model. */
export const lookupPlan = (read: LookupRead, codeMode: boolean) =>
  lookupStageDocument(read.deps)(turnOf(read), codeMode)

export const lookupDocument = (read: LookupRead, codeMode: boolean) => lookupPlan(read, codeMode).document

/** The handles a caller's JSON compiles to: the card assembled under its rows (its code in the caller's sandbox), its
 *  history as a branch, the turn opened at the state the caller says. */
export const compileLookup = (input: LookupInput) =>
  Effect.flatMap(Effect.serviceOption(CodeSandbox), (sandbox) =>
    compileLookupWith(input, Option.getOrUndefined(Option.map(sandbox, (s) => s.preparePure))),
  )

/** `compileLookup` with the card's code run by `preparePure` (none: a card with code is refused), for a reader that
 *  holds no sandbox service (view.ts). */
export const compileLookupWith = (input: LookupInput, preparePure: ((source: string) => PureInvoker) | undefined) =>
  Effect.gen(function* () {
    const A = yield* tryCapability(
      "lookup",
      input.card.logic !== undefined && !preparePure ? "sandbox-fault" : "rejected",
      () => assemble(prepareCard(input.card, 0, undefined, preparePure && { preparePure }), input.rows ?? {}),
    )
    const { path, notes, evidence } = historyOf(input.turns, input.notes)
    const budget = requestedBudget(input.budget)
    const here = derivedFor(makeTurnMemoCore(), A, () => budget).at(path)
    const state = input.state ?? here.state
    const line = expandInput(input.input, A.resolved.names)
    const opened = openTurn(here.resources(state), here.resident(), line)
    if ("invalid" in opened) return yield* new Rejected({ message: `${opened.invalid}: not invocable` })
    const anchor = path.at(-1)?.id ?? null
    return {
      deps: {
        compiledState: A.prepared.state,
        ask: offstageOver(A),
        evidence,
        sources: {
          history: input.turns !== undefined,
          notes: input.notes !== undefined,
          state: input.state !== undefined || !A.prepared.state.isEmpty,
        },
      },
      here,
      entries: A.lore.entries,
      path,
      notes,
      seed: input.seed ?? (anchor === null ? 0 : anchor + 1),
      boundary: undefined,
      recall: true,
      execution: input.execution,
      leads: input.leads,
      input: line,
      ...(input.turnNarrative?.length && { turnNarrative: input.turnNarrative }),
      ...(input.turnProse?.trim() && { turnProse: input.turnProse }),
      state,
      events: input.events ?? [],
      deliveries: opened.deliveries,
      looked: opened.looked,
    } satisfies LookupRead
  })

export const executeLookup = (input: LookupInput) =>
  Effect.gen(function* () {
    const { deps, ...read } = yield* compileLookup(input)
    const at: LookupAt = { ...read, engine: yield* engineFor(deps) }
    const prepared = yield* lookupAt(at)
    if (!prepared)
      return { deliveries: at.deliveries, disclosures: at.looked, recalledNotes: [], recalledHistory: [], stages: {} }
    return {
      deliveries: prepared.deliveries,
      disclosures: [...prepared.disclosures],
      recalledNotes: prepared.recalledNotes.flatMap((n) => {
        const text = prepared.recalledBodies.get(n.bodyHash)
        return text === undefined ? [] : [{ key: n.key, summary: n.summary, text }]
      }),
      recalledHistory: recalledTurns(at.path, prepared.recalledHistory),
      stages: prepared.stages.lookup ? { lookup: prepared.stages.lookup } : {},
    } satisfies LookupOutput
  })

export const lookupOp = /* @__PURE__ */ defineOp({
  name: "lookup",
  title: "Look up what a turn reads",
  description:
    "Resolve lore deliveries, disclosures, recalled notes and earlier turns to quote for a turn. Check stages.lookup for degraded results.",
  input: LookupInput,
  output: LookupOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  run: executeLookup,
})
