// The narrate document asked for as data: a card under the player's rows and what the turn reads, assembled here as a
// story assembles its own (prompt.ts).
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Schema } from "effect"
import { assemble, prepareCard, type Assembly } from "../assembly.ts"
import { requestedBudget, WindowRequest } from "../budget.ts"
import { Card } from "../card.ts"
import { chronicleAt } from "../context-engine/chronicle.ts"
import { transcriptEpoch } from "../epoch.ts"
import { ExternalEvidence } from "../external-evidence.ts"
import { Hat, type Msg } from "../fragment.ts"
import { NodeId, ResourceId } from "../ids.ts"
import { Layer, StoryPaletteChoices, StoryProductChoices, StoredPersonaChoice } from "../layer.ts"
import { Names } from "../names.ts"
import { ExecutionMode } from "../plan.ts"
import { narratorMessages, projectModelTranscript, resolveDeterministicWindow, turnTranscript } from "../projection.ts"
import { TurnInput } from "../prompt-input.ts"
import { Rejected } from "../rejected.ts"
import { compilingRoles, RolesInput, storyInvocation } from "../story-agents.ts"
import { KnotId } from "../storybook.ts"
import { tryCapability, type CapabilityError } from "./env.ts"
import { compileNarrate, type CompiledPrompt, type NarratePromptInput } from "./prompt.ts"
import { branchOf, TranscriptTurn } from "./transcript.ts"

/** The player's writing pack, persona and story choices on a card. */
export const StoryRows = Schema.Struct({
  pack: Schema.optionalKey(Layer),
  personaChoice: Schema.optionalKey(StoredPersonaChoice),
  persona: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        name: Schema.String,
        text: Schema.String,
      }),
    ),
  ),
  names: Schema.optionalKey(Names),
  palette: Schema.optionalKey(StoryPaletteChoices),
  products: Schema.optionalKey(StoryProductChoices),
})

/** A lore body as it was delivered: frozen at its revision. */
export const Delivery = Schema.Struct({
  resourceId: ResourceId,
  revision: Schema.String,
  title: Schema.String,
  text: Schema.String,
  source: Schema.Literals(["card", "pack"]),
  residency: Schema.Literals(["permanent", "window", "turn"]),
  superseded: Schema.optionalKey(Schema.String),
})

/** An earlier turn as the narrator reads it again, word for word: what lookup handed over (`recalledHistory`). */
export const RecalledTurn = Schema.Struct({
  nodeId: NodeId,
  /** Which turn of the story it was, by the player's lines. */
  turn: Schema.Int,
  input: Schema.String,
  told: Schema.optionalKey(Schema.Array(Schema.String)),
  prose: Schema.String,
  truncated: Schema.optionalKey(Schema.Boolean),
})

/** The narrate document's materials: a card under the player's rows, the scene's condition scope and state text, the
 *  history the narrator reads, what was delivered and recalled for this turn, and the player's line. The model's hat
 *  and wire say, when the caller knows them. */
export const NarratePromptRequest = Schema.Struct({
  execution: Schema.optionalKey(ExecutionMode),
  card: Card,
  rows: Schema.optionalKey(StoryRows),
  /** The condition scope (`state`, `derived`, `meta`, `lore`) the card's `when`s read; `{ state }` at the
   *  card's initial state when absent. */
  context: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  stateText: Schema.optionalKey(Schema.String),
  chronicle: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Schema.String, turnRefs: Schema.Array(NodeId) }))),
  history: Schema.optionalKey(
    Schema.Array(Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String })),
  ),
  /** Structured turn history (`TranscriptTurn[]`, the same shape `lookup`, `dream`, and `inMemoryContextPort` take):
   *  exchanges and silent `told` steps fold into `<world_interlude>` in order. Mutually exclusive with `history`. */
  turns: Schema.optionalKey(Schema.Array(TranscriptTurn)),
  /** Optional window ceiling applied to `turns` (matches `memory.retrieve` `budget` so retired turns are not re-sent). */
  budget: Schema.optionalKey(WindowRequest),
  /** What the turn's own action told before its prose, in its creator's words. */
  interlude: Schema.optionalKey(Schema.Array(Schema.String)),
  told: Schema.optionalKey(Schema.Array(Delivery)),
  recalledNotes: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String }))),
  externalEvidence: Schema.optionalKey(Schema.Array(ExternalEvidence)),
  recalledHistory: Schema.optionalKey(Schema.Array(RecalledTurn)),
  storybook: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: KnotId, title: Schema.String, text: Schema.String, rawText: Schema.String })),
  ),
  motifs: Schema.optionalKey(Schema.Array(Schema.String)),
  input: TurnInput,
  events: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Whose narrator writes it: the player's settings; the tavern's own when compiled in one. */
  roles: Schema.optionalKey(RolesInput),
  hat: Schema.optionalKey(Hat),
  wire: Schema.optionalKey(
    Schema.Struct({
      format: Schema.optionalKey(Schema.Literals(["anthropic", "openai-compatible", "gemini"])),
      prefill: Schema.optionalKey(Schema.Boolean),
      reasoningBack: Schema.optionalKey(Schema.Boolean),
      cache: Schema.optionalKey(Schema.Literals(["5m", "1h", "off"])),
      /** How the call runs: alone (`oneshot`, the default), in a short loop (`burst`), or in a story's session. */
      cadence: Schema.optionalKey(Schema.Literals(["oneshot", "burst", "session"])),
    }),
  ),
})
export type NarratePromptRequest = typeof NarratePromptRequest.Type

/** The narrate document's materials as assembled (a story's own): the hat and wire are the model's. */
export type NarratePrompt = Omit<NarratePromptInput, "hat" | "wire"> & { lore?: Assembly["lore"] }

/** The assembled materials of a request; a story's pass through. */
export const narratePromptOf = (r: Omit<NarratePromptRequest, "hat" | "wire"> | NarratePrompt): NarratePrompt => {
  if ("resolvedTrace" in r) return r
  if (r.history !== undefined && r.turns !== undefined)
    throw new Rejected({ message: "narrate prompt takes either history or turns, not both" })
  const { logic: _logic, ...card } = r.card // the card's code shapes state, never the document
  const A = assemble(prepareCard(card, 0), r.rows ?? {})
  let history: readonly Msg[] = r.history ?? []
  let chronicle = r.chronicle
  let recalledHistory = r.recalledHistory
  if (r.turns !== undefined) {
    const branch = branchOf(r.turns)
    const ep = transcriptEpoch(branch)
    const win = resolveDeterministicWindow(projectModelTranscript(branch), requestedBudget(r.budget))
    const outside = win.cutAfter === undefined ? 0 : ep.findIndex((t) => t.id === win.cutAfter) + 1
    const windowStart = branch.length - ep.length + outside
    history = narratorMessages(win.entries)
    if (chronicle === undefined) {
      const projected = chronicleAt(branch, windowStart, (t) => turnTranscript(t).length > 0).entries
      if (projected.length) chronicle = projected
    }
    if (recalledHistory?.length) {
      const activeIds = new Set(branch.slice(windowStart).map((t) => t.id))
      recalledHistory = recalledHistory.filter((t) => !activeIds.has(t.nodeId))
    }
  }
  return {
    card: A.prepared.card,
    ...(r.execution && { execution: r.execution }),
    compiledState: A.prepared.state,
    resolvedTrace: A.trace,
    lore: A.lore,
    state: r.context ?? { state: A.prepared.state.initial },
    ...(chronicle?.length && { chronicle }),
    history,
    ...(r.interlude && { interlude: r.interlude }),
    told: r.told ?? [],
    ...(r.recalledNotes && { recalledNotes: r.recalledNotes }),
    ...(r.externalEvidence && { externalEvidence: r.externalEvidence }),
    ...(recalledHistory?.length && { recalledHistory }),
    ...(r.storybook && { storybook: r.storybook }),
    ...(r.stateText !== undefined && { stateText: r.stateText }),
    ...(r.motifs && { motifs: r.motifs }),
    input: r.input,
    ...(r.events && { events: r.events }),
    packNames: A.packNames,
  }
}

/** The narrate document for a request (compiler.ts `prompt/narrate`), at the cadence the call runs at when its wire
 *  names none (a lone call's, `oneshot`, unless the caller says). No model is asked. */
export const narrateDocument = (r: NarratePromptRequest): Effect.Effect<CompiledPrompt, CapabilityError> =>
  Effect.gen(function* () {
    const cadence = r.wire?.cadence ?? (yield* CallCadenceRef)
    const roles = yield* compilingRoles(r.roles)
    return yield* tryCapability("prompt", "rejected", () => {
      const model: Model = {
        format: r.wire?.format ?? "openai-compatible",
        model: "",
        prefill: r.wire?.prefill ?? true,
      }
      const { invocation } = storyInvocation(roles, "narrate", model, { execution: r.execution, hat: r.hat })
      return compileNarrate({ ...narratePromptOf(r), wire: { ...r.wire, cadence } }, invocation)
    })
  })
