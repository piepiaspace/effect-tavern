import { Schema } from "effect"
import type { NodeId, ResourceId } from "./ids.ts"
import type { DeliverySnapshot } from "./context.ts"
// A turn stores the input, frozen context, prose and settlement outputs. The runtime folds world state along
// its branch. The tree operations (branch, checkout, drop) live in log.ts.
import type { DomainChange } from "./world.ts"
import type { Effect_ } from "./card.ts"
import type { Part } from "./fragment.ts"
import type { Disclosure } from "./lore.ts"
import type { SiblingKind, StageMap, TurnEnd } from "./stage-state.ts"

export interface Input {
  text: string
  note?: string // this-turn-only instruction, never rendered for past turns
  invoke?: readonly ResourceId[] // entries requested by the player this turn
}
export interface RecordTargets {
  products: readonly string[]
  readouts: readonly string[]
}
export const StageNotebook = Schema.Struct({
  nextDirection: Schema.optionalKey(Schema.String),
  beats: Schema.optionalKey(Schema.Array(Schema.String)),
  offscreen: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type StageNotebook = typeof StageNotebook.Type

export interface Turn {
  id: NodeId
  parent: NodeId | null
  input: Input
  deliveries: readonly DeliverySnapshot[] // frozen context actually supplied this turn
  read: readonly Disclosure[] // lore disclosed through retrieval, invocation or an open offer
  boundary?: true // starts a new transcript window; state and products still fold over the full path
  passage?: true // automatic transition, never dispatches another passage on settlement
  passageSeed?: Pick<Turn, "products" | "changes"> // interval digest before this passage generated its own outputs
  opening?: readonly (typeof Effect_.Type)[] // a greeting's effects, applied before anything else on the path
  answers: Readonly<Record<string, string>> // readout id → option id, chosen at record; settled by code on replay
  end: TurnEnd // stage-state.ts: stopped (the player halted the prose) and truncated (upstream cut it) keep the partial
  beforeOver?: Exclude<TurnEnd, "over"> // how this leaf ended before a record made rules.over hold
  direction?: string // the complete direction supplied to the narrator for this turn
  notebook?: StageNotebook // branch-local notes for the next turn
  notebookEdited?: true // a player's complete replacement, including an explicit clear
  motifs?: readonly string[] // offstage editorial material, separate from the player’s notebook
  reply: readonly Part[] // the model's output as parts; the prose is `textOf(reply)` and non-authoritative
  adjust?: readonly (typeof Effect_.Type)[] // the player's field edits on this node, applied last in the fold; replayed like any effect
  sibling?: SiblingKind // which action made this sibling; absent on a player's own turn
  changes: readonly DomainChange[]
  // the narrator's prose before polish, kept only when polish changed it: `reply` is always the prose in force (search,
  // export and the next turns' history read it), and polish reads `rawProse ?? textOf(reply)`
  recordTargets?: RecordTargets // questions eligible on the scene the narrator saw, before any post-stage ran
  rawProse?: string
  stageRevision?: number // counts committed stage writes, including reruns that produced the same output
  stages?: StageMap // the stages' outcomes (stage-state.ts): never progress, never "pending"
  products: Readonly<Record<string, unknown>> // per-turn chronicle/theater outputs only; world writes live in changes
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
