import type { JsonPatch, Schema } from "effect"
import type { Boundary } from "./card.ts"
import type { ChronicleEntry } from "./context-engine/chronicle.ts"
import type { RecalledTurn } from "./context-engine/recalled-history.ts"
import type { NoteDeltaOp, NoteRecallSnapshot } from "./context-engine/notes.ts"
import type { DeliverySnapshot } from "./context.ts"
import type { ExternalEvidence } from "./external-evidence.ts"
import type { Part } from "./fragment.ts"
import type { TurnInput } from "./prompt-input.ts"
import type { NodeId } from "./ids.ts"
import type { Disclosure } from "./lore.ts"
import type { FrozenPlan, PipelinePolicy } from "./plan.ts"
import type { ProseStatus, SiblingKind, StageMap } from "./stage-state.ts"
import type { KnotId } from "./storybook.ts"

export type Input = TurnInput

/** The same turn boundary for persisted story summaries and in-memory evidence. */
export const isTurnInput = (input: unknown): boolean => {
  if (!input || typeof input !== "object") return false
  const value = input as { text?: unknown; note?: unknown; invoke?: unknown; attachments?: unknown; refs?: unknown }
  return (
    (typeof value.text === "string" && value.text !== "") ||
    (value.note !== undefined && value.note !== null) ||
    [value.invoke, value.attachments, value.refs].some((a) => Array.isArray(a) && a.length > 0)
  )
}

/** The node's first facts: a greeting's or passage's own effects, or the action the turn rolled through the card's
 *  code before its plan was read (`act`, with the seed it drew). Never written by a stage: a record rerun leaves it
 *  standing, and a reword or an edit copies it whole, seed included. */
export interface PreTurnFact {
  readonly patches: readonly JsonPatch.JsonPatchOperation[]
  readonly events: readonly string[]
  /** What the act told of itself, for the prose. */
  readonly narrative?: readonly string[]
  readonly act?: { readonly type: string; readonly payload?: Schema.Json; readonly seed: number }
}

/** What record read off the established scene. A record rerun replaces it, a skip empties it; nothing else on the
 *  node, nor any node after it, moves. What card.logic owns in it is only what the card's
 *  own normalize wrote: record's draft never supplies one (state-authority.ts). */
export interface RecordFact {
  readonly patches: readonly JsonPatch.JsonPatchOperation[]
  readonly events: readonly string[]
}

/** What happened on the node after it landed, in the order it happened: the index is the order. An act is a fact,
 *  never run again; a setField is the player's own edit; a migrated one holds the act and setField patches of a node
 *  written before facts were kept by source (sqlite-causal-nodes.ts), and is never written again. */
export type TurnAmendment =
  | {
      readonly kind: "act"
      readonly seed: number
      readonly type: string
      readonly payload?: Schema.Json
      readonly patches: readonly JsonPatch.JsonPatchOperation[]
      readonly events: readonly string[]
      readonly narrative?: readonly string[]
    }
  | { readonly kind: "setField"; readonly patches: readonly JsonPatch.JsonPatchOperation[] }
  | { readonly kind: "migrated"; readonly patches: readonly JsonPatch.JsonPatchOperation[] }

/** The prose as polish left it, and whether the turn reads as it. The event is the same in either wording, so it hangs
 *  on the node as `record` does: a version with a future of its own is a sibling. */
export interface Polished {
  readonly text: string
  readonly shown: boolean
}

export interface Turn {
  id: NodeId
  parent: NodeId | null
  seed?: number // deterministic per-turn seed for Tier 2 pure functions & catalog variants
  input: Input
  facts?: string // what the command set down as having happened: the scene record and the theaters read with no prose
  commandStages?: PipelinePolicy // the stages the turn's command asked for itself: a swipe, reword or edit asks again
  frozenPlan?: FrozenPlan // the stages the turn's plan opened, frozen before its first model call; `laid`
  // the facts by source, folded in this order (turn-fold.ts): parent ─pre→ ─record→ ─amendments[0..]→ state
  pre?: PreTurnFact
  record?: RecordFact
  amendments?: readonly TurnAmendment[]
  actCount?: number // the seeds card.logic.act has drawn on this node: pre.act the first, each act amendment the next
  deliveries: readonly DeliverySnapshot[] // frozen context actually supplied this turn
  recalledNotes?: readonly NoteRecallSnapshot[] // dormant notes recalled into Zone 4 this turn (bodies in CAS)
  externalEvidence?: readonly ExternalEvidence[] // outside results lookup picked for this turn's prose; never state or lore
  recalledHistory?: readonly NodeId[] // earlier turns lookup handed this turn's prose word for word (recalled-history.ts)
  recalledHistorySnapshot?: readonly RecalledTurn[] // frozen bounded passages so showPolished flips never rewrite recalled text
  read: readonly Disclosure[] // lore disclosed through retrieval, invocation or an open offer
  boundary?: Boundary // the passage that opened it closed the story before it; state still folds over the full path
  passage?: true // automatic transition, never dispatches another passage on settlement
  proseStatus: ProseStatus
  over?: "passage" | "rule" // the story ends here, no child: its passage's `end`, or the card's `over` holding on it
  activeKnots?: readonly KnotId[] // storybook active knot pointers after this turn's post-turn diverts (#343)
  motifs?: readonly string[] // offstage editorial material: recent overused imagery for the next turn to avoid (#327)
  noteOps?: readonly NoteDeltaOp[] // what this node changed in the branch's notes, one op a key (context-engine/notes.ts)
  chronicle?: readonly ChronicleEntry[] // chronological entries for the turns covered by this anchor's dream (#390)
  dreamt?: true // a dream has read the branch up to here, whether or not it wrote a note (#332)
  reply: readonly Part[] // the narrator's output as parts, never rewritten; what the turn reads as is `prose(t)`
  polished?: Polished // polish's take on the same prose, beside the narrator's; absent when polish changed nothing
  sibling?: SiblingKind // which action made this sibling; absent on a player's own turn
  theaters: Readonly<Record<string, unknown>> // per-turn reader-facing companion theater outputs
  stageRevision?: number // counts committed stage writes, including reruns that produced the same output
  stages?: StageMap // stages' outcomes: never progress, never "pending"
}

/** A node laid whole, as authored (a greeting, a passage's opening), not played: no plan ran on it. The frozen plan is
 *  that fact, written in the same write as every played node (pipeline/stages/narration.ts `pend`), never beside it;
 *  a store from before plans gives each played turn the plan it ran under (server sqlite-causal-nodes.ts). */
export const laid = (t: Pick<Turn, "frozenPlan">): boolean => t.frozenPlan === undefined

/** Whose supplied prose a node holds: the player's own (an edit), or the turn's caller's (a greeting, a passage, a
 *  command's prose). None when its prose is not supplied. */
export const suppliedBy = (t: Pick<Turn, "proseStatus" | "sibling">): "caller" | "player" | undefined =>
  t.proseStatus !== "supplied" ? undefined : t.sibling === "edit" ? "player" : "caller"

export const textOf = (parts: readonly Part[]): string =>
  parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("")

/** The prose the turn reads as, for every reader of it: the polished take while shown, else the narrator's. */
export const prose = (t: Pick<Turn, "reply" | "polished">): string =>
  t.polished?.shown ? t.polished.text : textOf(t.reply)

/** The reply with `prose(t)` as its text, its other parts in place: what the model transcript carries. */
export const shownReply = (t: Pick<Turn, "reply" | "polished">): readonly Part[] => {
  if (!t.polished?.shown) return t.reply
  const { text } = t.polished
  let first = true
  return t.reply.flatMap((p): Part[] => (p.type !== "text" ? [p] : first ? ((first = false), [{ ...p, text }]) : []))
}

export const deliveredIn = (t: Turn): Disclosure[] => [...t.read]
export const deliveredOn = (path: readonly Turn[], extra: readonly Disclosure[] = []): Disclosure[] => [
  ...path.flatMap(deliveredIn),
  ...extra,
]
