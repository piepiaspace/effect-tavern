// The turn's plan (#348 FR-4 / DP-4): which stages one turn runs, resolved once and frozen before any model is called.
// Pure: it reads declared intents and what the turn itself establishes, never a model, a store or the clock.
import { Result, Schema } from "effect"
import { Rejected } from "./rejected.ts"
import type { KnotId } from "./storybook.ts"

/** Stage switches as a card, a storybook knot, a command or a story declares them; an undeclared stage defers to the
 *  next layer down. */
export const PipelinePolicy = Schema.Struct({
  /** Retrieval for the narrator. */
  lookup: Schema.optionalKey(Schema.Boolean),
  narrate: Schema.optionalKey(Schema.Boolean),
  /** Polish of the narrated prose. */
  polish: Schema.optionalKey(Schema.Boolean),
  /** State and events read from the established scene. */
  record: Schema.optionalKey(Schema.Boolean),
  /** Side products read from the established scene. */
  theater: Schema.optionalKey(Schema.Boolean),
  /** Model calls outside the turn's own line: motifs, the handoff prewarm, storybook cue probes. */
  offstage: Schema.optionalKey(Schema.Boolean),
})
export type PipelinePolicy = typeof PipelinePolicy.Type
export type PipelineStage = keyof PipelinePolicy

export const PIPELINE_STAGES = Object.keys(PipelinePolicy.fields) as readonly PipelineStage[]

/** The literary RP turn a card gets with no `pipeline` at all. */
export const DEFAULT_RP_POLICY: Required<PipelinePolicy> = {
  lookup: true,
  narrate: true,
  polish: true,
  record: true,
  theater: true,
  offstage: true,
}

/** Which layer decided a stage, for a UI to explain the plan: the layer whose value stands, or `scene` when the stage
 *  was wanted but the turn does not establish what it works on. */
export type PlanSource = "default" | "card" | "knot" | "command" | "story" | "scene"

export interface ExecutionPlan {
  readonly stages: Required<PipelinePolicy>
  readonly from: Readonly<Record<PipelineStage, PlanSource>>
}

/** An active knot as the plan reads it (a `StorybookKnot` fits). */
export interface KnotPolicy {
  readonly id: KnotId
  readonly pipeline?: PipelinePolicy
}

/** Two active knots declaring opposite values for one stage. `off` and `on` are the least ids on each side, so the
 *  same set of knots names the same pair in any order. */
export interface PolicyConflict {
  readonly stage: PipelineStage
  readonly off: KnotId
  readonly on: KnotId
}

/** The active knots' policies as one: a stage declared by some knots, all alike, takes their value; undeclared stays
 *  undeclared; opposite values are a conflict, never an override. Independent of the knots' order. */
export const mergeKnotPolicies = (
  knots: readonly KnotPolicy[],
): { readonly policy: PipelinePolicy; readonly conflicts: readonly PolicyConflict[] } => {
  const policy: { -readonly [K in PipelineStage]?: boolean } = {}
  const conflicts: PolicyConflict[] = []
  for (const stage of PIPELINE_STAGES) {
    const saying = (value: boolean) =>
      knots
        .filter((k) => k.pipeline?.[stage] === value)
        .map((k) => k.id)
        .sort()
    const [off, on] = [saying(false), saying(true)]
    if (off.length && on.length) conflicts.push({ stage, off: off[0], on: on[0] })
    else if (off.length || on.length) policy[stage] = on.length > 0
  }
  return { policy, conflicts }
}

const conflictMessage = (c: PolicyConflict) =>
  `storybook knots ${c.off} and ${c.on} are active together and disagree on ${c.stage}: ${c.off} turns it off, ${c.on} on`

export interface PlanInput {
  /** The command's own `stages`: an explicit request, refused when the turn cannot honour it. */
  readonly command?: PipelinePolicy
  /** The knots active once pre-logic and pure diverts have settled. */
  readonly knots?: readonly KnotPolicy[]
  readonly card?: PipelinePolicy
  /** The player's policy for this story: the outer clamp. */
  readonly story?: PipelinePolicy
  /** What the command establishes itself: prose it supplies, facts it declares. */
  readonly supplied?: { readonly prose?: boolean; readonly facts?: boolean }
}

/** Resolves the frozen plan. Per stage the creator's intent is the first declared of command, merged knots, card and
 *  default; the story's policy then clamps it from outside: `false` always wins, `true` turns the stage on, but only
 *  where the turn establishes what the stage works on —
 *  - narrate: no prose supplied by the command;
 *  - lookup, polish: narration in this turn (they serve and refine generated prose);
 *  - record, theater: an established scene — narrated or supplied prose, or explicit facts.
 *  A stage wanted without its ground is off (`scene`) when only defaults, card, knots or story wanted it, and
 *  `Rejected` when the command asked for it. Stages are resolved independently: closing record leaves theater as it
 *  is. Conflicting active knots are `Rejected` before anything else. */
export const resolvePlan = (input: PlanInput): Result.Result<ExecutionPlan, Rejected> => {
  const merged = mergeKnotPolicies(input.knots ?? [])
  if (merged.conflicts.length) return Result.fail(new Rejected({ message: conflictMessage(merged.conflicts[0]) }))
  const layers: readonly [Exclude<PlanSource, "story" | "scene">, PipelinePolicy | undefined][] = [
    ["command", input.command],
    ["knot", merged.policy],
    ["card", input.card],
    ["default", DEFAULT_RP_POLICY],
  ]
  const stages = { ...DEFAULT_RP_POLICY }
  const from = {} as Record<PipelineStage, PlanSource>
  let refused: Rejected | undefined
  const decide = (stage: PipelineStage, grounded: boolean, why: string) => {
    const [source, intent] = layers.flatMap(([s, p]) => (p?.[stage] === undefined ? [] : [[s, p[stage]] as const]))[0]
    const outer = input.story?.[stage]
    const wanted = outer ?? intent
    if (wanted && !grounded && input.command?.[stage] === true) refused ??= new Rejected({ message: `${stage} ${why}` })
    stages[stage] = wanted && grounded
    from[stage] = wanted && !grounded ? "scene" : outer === undefined ? source : "story"
  }
  const supplied = input.supplied ?? {}
  decide("narrate", !supplied.prose, "has nothing to write: the command supplies its prose")
  decide("lookup", stages.narrate, "serves narration, and this turn narrates nothing")
  decide("polish", stages.narrate, "polishes narrated prose, and this turn narrates nothing")
  const scene = stages.narrate || !!supplied.prose || !!supplied.facts
  decide("record", scene, "requires established prose or explicit facts")
  decide("theater", scene, "requires established prose or explicit facts")
  decide("offstage", true, "")
  return refused ? Result.fail(refused) : Result.succeed({ stages, from })
}
