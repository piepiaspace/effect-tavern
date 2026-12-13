import { Schema, type JsonPatch } from "effect"
import type { NoteDeltaOp } from "./context-engine/notes.ts"
import type { DeliverySnapshot } from "./context.ts"
import type { Part } from "./fragment.ts"
import type { NodeId, ResourceId } from "./ids.ts"
import type { Disclosure } from "./lore.ts"
import type { SiblingKind, StageMap, TurnEnd } from "./stage-state.ts"

export interface Input {
  text: string
  note?: string // this-turn-only instruction, never rendered for past turns
  invoke?: readonly ResourceId[] // entries requested by the player this turn
}

/** The same turn boundary for persisted story summaries and in-memory evidence. */
export const isTurnInput = (input: unknown): boolean => {
  if (!input || typeof input !== "object") return false
  const value = input as { text?: unknown; note?: unknown; invoke?: unknown }
  return (
    (typeof value.text === "string" && value.text !== "") ||
    (value.note !== undefined && value.note !== null) ||
    (Array.isArray(value.invoke) && value.invoke.length > 0)
  )
}

export const StageNotebook = Schema.Struct({
  nextDirection: Schema.optionalKey(Schema.String),
  beats: Schema.optionalKey(Schema.Array(Schema.String)),
  offscreen: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type StageNotebook = typeof StageNotebook.Type

/** A greeting's or passage's own effects, folded before anything else on the node: the state its record, gate and
 *  narrator read. Never written by a stage, so a rerun record replaces `patches` and leaves the opening standing. */
export interface Opening {
  readonly patches?: readonly JsonPatch.JsonPatchOperation[]
  readonly events?: readonly string[]
}

export interface Turn {
  id: NodeId
  parent: NodeId | null
  seed?: number // deterministic per-turn seed for Tier 2 pure functions & catalog variants
  input: Input
  deliveries: readonly DeliverySnapshot[] // frozen context actually supplied this turn
  read: readonly Disclosure[] // lore disclosed through retrieval, invocation or an open offer
  opening?: Opening // fold order: prev ─opening→ pre ─patches→ afterTurn ─adjustPatch→ state
  boundary?: true // starts a new transcript window; state still folds over the full path
  passage?: true // automatic transition, never dispatches another passage on settlement
  end: TurnEnd
  beforeOver?: Exclude<TurnEnd, "over"> // how this leaf ended before record made card.over hold
  direction?: string // complete direction supplied to the narrator for this turn
  notebook?: StageNotebook // branch-local notes for the next turn
  notebookEdited?: true // a player's complete replacement, including an explicit clear
  motifs?: readonly string[] // offstage editorial material, separate from the player's notebook (#327)
  noteOps?: readonly NoteDeltaOp[] // what this node changed in the branch's notes, one op a key (context-engine/notes.ts)
  dreamt?: true // a dream has read the branch up to here, whether or not it wrote a note (#332)
  handoff?: string // prose Epoch Handoff covering the branch up to this node, prewarmed by dreaming (#332)
  windowStart?: NodeId // sticky start of the active narrate transcript locked when a window swap triggers (#332)
  reply: readonly Part[] // model output as parts; prose is `textOf(reply)` and non-authoritative
  rawProse?: string // narrator prose before polish, kept only when polish changed it
  sibling?: SiblingKind // which action made this sibling; absent on a player's own turn
  patches: readonly JsonPatch.JsonPatchOperation[] // RFC 6902 world state delta (normalized & validated on write)
  adjustPatch?: readonly JsonPatch.JsonPatchOperation[] // player's manual overrides on this node (applied last in fold)
  events: readonly string[] // discrete semantic events emitted this turn
  theaters: Readonly<Record<string, unknown>> // per-turn reader-facing companion theater outputs
  stageRevision?: number // counts committed stage writes, including reruns that produced the same output
  stages?: StageMap // stages' outcomes: never progress, never "pending"
}

export const textOf = (parts: readonly Part[]): string =>
  parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("")

export const prose = (t: Turn): string => textOf(t.reply)

export const deliveredIn = (t: Turn): Disclosure[] => [...t.read]
export const deliveredOn = (path: readonly Turn[], extra: readonly Disclosure[] = []): Disclosure[] => [
  ...path.flatMap(deliveredIn),
  ...extra,
]
