import type { NodeId, ResourceId } from "./ids.ts"
import type { DeliverySnapshot } from "./context.ts"
// §17: one node per turn = the player's input plus every block the system produced for it. Only LLM outputs and seeds
// are stored; events, state and deliveries are derived along the path. The tree itself (parents, siblings as versions,
// head, drop) is src/log.ts; this file is what a node holds.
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
export interface Brief {
  must: readonly string[]
  may: readonly string[]
  tone?: string
}
export interface Turn<B> {
  id: NodeId
  parent: NodeId | null
  input: Input
  deliveries: readonly DeliverySnapshot[] // frozen context actually supplied this turn
  opportunities: readonly (Disclosure & { text: string })[] // frozen gate candidates for reword/check
  read: readonly Disclosure[] // lore delivered by lookup
  boundary?: true // starts a new transcript window; state and products still fold over the full path
  passage?: true // automatic transition, never dispatches another passage on settlement
  passageSeed?: Pick<Turn<B>, "products" | "changes"> // interval digest before this passage generated its own outputs
  opening?: readonly (typeof Effect_.Type)[] // a greeting's effects, applied before anything else on the path
  beats: readonly B[] // decide + seed, settled by code on replay
  answers: Readonly<Record<string, string>> // readout id → option id, chosen at record; settled by code on replay
  end: TurnEnd // stage-state.ts: stopped (the player halted the prose) and truncated (upstream cut it) keep the partial
  beforeOver?: Exclude<TurnEnd, "over"> // how this leaf ended before a record made rules.over hold
  brief: Brief
  reply: readonly Part[] // the model's output as parts; the prose is `textOf(reply)` and non-authoritative
  fired: readonly Disclosure[] // reveals confirmed by check; count as delivered
  adjust?: readonly (typeof Effect_.Type)[] // the player's field edits on this node, applied last in the fold; replayed like any effect
  violated: readonly string[]
  sibling?: SiblingKind // which action made this sibling; absent on a player's own turn
  changes: readonly DomainChange[]
  // the narrator's prose before polish, kept only when polish changed it: `reply` is always the prose in force (search,
  // export and the next turns' history read it), and polish and check read `rawProse ?? textOf(reply)`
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
export const prose = <B>(t: Turn<B>): string => textOf(t.reply)

export const deliveredIn = <B>(t: Turn<B>): Disclosure[] => [...t.read, ...t.fired]
export const deliveredOn = <B>(path: readonly Turn<B>[], extra: readonly Disclosure[] = []): Disclosure[] => [
  ...path.flatMap(deliveredIn),
  ...extra,
]
