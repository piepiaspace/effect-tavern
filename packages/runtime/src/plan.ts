// The turn's plan (#348 FR-4 / DP-4): which stages one turn runs, resolved once and frozen before any model is called.
// Pure: it reads declared intents and what the turn itself establishes, never a model, a store or the clock.
import { Result, Schema } from "effect"
import { Rejected } from "./rejected.ts"
import type { KnotId } from "./storybook.ts"

/** Stage switches as a card, a storybook knot, a command or a story declares them; an undeclared stage defers to the
 *  next layer down. */
export const PipelinePolicy = Schema.Struct({
  /** Recall of lore and notes for the turn's prose. */
  lookup: Schema.optionalKey(Schema.Boolean),
  narrate: Schema.optionalKey(Schema.Boolean),
  /** Polish of the turn's prose, narrated or supplied. */
  polish: Schema.optionalKey(Schema.Boolean),
  /** State and events read from the established scene. */
  record: Schema.optionalKey(Schema.Boolean),
  /** Side products read from the established scene. */
  theater: Schema.optionalKey(Schema.Boolean),
  /** Model calls outside the turn's own line — motifs, the handoff prewarm, storybook cue probes, dreaming — closed
   *  together when false. */
  offstage: Schema.optionalKey(Schema.Boolean),
  /** The background dream that keeps the branch's notes: an offstage call, so a closed offstage closes it too. */
  dream: Schema.optionalKey(Schema.Boolean),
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
  dream: true,
}

/** Which layer decided a stage, for a UI to explain the plan: the layer whose value stands; `unmet` when the stage
 *  was wanted but the turn lacks what it works on; `unasked` when only the default wanted it and the default asks it
 *  only of a narrated turn. */
export type PlanSource = "default" | "card" | "knot" | "command" | "story" | "unmet" | "unasked"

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
  /** What the command establishes itself: prose it supplies, facts it declares. Supplied prose is the caller's
   *  (polished only when a layer asks for it) or the player's: their own words, or prose they keep as it stands, never
   *  polished, whatever any layer says. */
  readonly supplied?: { readonly prose?: "caller" | "player"; readonly facts?: boolean }
}

/** Resolves the frozen plan in two passes. The first is intent: per stage the first declared of the story's `true`
 *  (the player forcing a stage on), the command, the merged knots, the card and the default, each stage on only where
 *  what it works on holds:
 *  - narrate: no prose supplied by the command (a turn has one prose);
 *  - polish: prose, narrated or supplied by the caller (never the player's own);
 *  - record, theater: an established scene — prose, or explicit facts (their models read what happened, never an
 *    unresolved intent);
 *  - dream: an open offstage;
 *  - lookup, offstage: nothing.
 *  Wanted without it, a stage is off (`unmet`), and `Rejected` when the command itself asked for it, unless the story
 *  closes that stage anyway. The default asks lookup and polish only of a narrated turn: recall nothing will read, or a
 *  rewrite of prose the caller supplied, is not what an undeclared stage should do; any declared `true` is honoured.
 *  The second pass is the story's `false` (`closedBy`): it only closes, and never refuses. Stages are otherwise
 *  independent: closing record leaves theater as it is. Conflicting active knots are `Rejected` before anything else. */
export const resolvePlan = (input: PlanInput): Result.Result<ExecutionPlan, Rejected> => {
  const merged = mergeKnotPolicies(input.knots ?? [])
  if (merged.conflicts.length) return Result.fail(new Rejected({ message: conflictMessage(merged.conflicts[0]) }))
  const { plan, refused } = resolved(input, merged.policy)
  return refused ? Result.fail(refused) : Result.succeed(plan)
}

/** The plan as it stands before a turn freezes one, for a reader to show (a story's view, `tavern story policy`, a
 *  card view's snapshot): per stage its value and the layer that decided it, or the two active knots whose
 *  disagreement refuses the turn. */
export type StandingPlan = ExecutionPlan | { readonly conflict: PolicyConflict }

/** The plan a player's line would freeze over these layers: no command, nothing supplied (`resolvePlan`). */
export const standingPlan = (input: Omit<PlanInput, "command" | "supplied">): StandingPlan => {
  const merged = mergeKnotPolicies(input.knots ?? [])
  return merged.conflicts.length ? { conflict: merged.conflicts[0] } : resolved(input, merged.policy).plan
}

type Supplied = NonNullable<PlanInput["supplied"]>
type Want = (stage: PipelineStage) => readonly [PlanSource, boolean]

/** The one pass: every stage at the value `want` gives it, on only where what it works on holds, in the order a stage's
 *  ground is decided by the ones before it. `unmet` names each stage wanted without its ground, and why. */
const settle = (want: Want, supplied: Supplied) => {
  const stages = { ...DEFAULT_RP_POLICY }
  const from = {} as Record<PipelineStage, PlanSource>
  const unmet: Partial<Record<PipelineStage, string>> = {}
  const decide = (stage: PipelineStage, { met = true, why = "", idle = false } = {}) => {
    const [by, wanted] = want(stage)
    const lacks = wanted && !met
    const unasked = wanted && by === "default" && idle
    if (lacks) unmet[stage] = `${stage} ${why}`
    stages[stage] = wanted && !lacks && !unasked
    from[stage] = lacks ? "unmet" : unasked ? "unasked" : by
  }
  decide("narrate", { met: !supplied.prose, why: "has nothing to write: the command supplies its prose" })
  const narrated = stages.narrate
  const scene = narrated || !!supplied.prose || !!supplied.facts
  decide("lookup", { idle: !narrated })
  decide("polish", {
    met: narrated || supplied.prose === "caller",
    why: supplied.prose === "player" ? "never rewrites the player's own prose" : "has no prose to polish",
    idle: !narrated,
  })
  decide("record", { met: scene, why: "requires established prose or explicit facts" })
  decide("theater", { met: scene, why: "requires established prose or explicit facts" })
  decide("offstage")
  decide("dream", { met: stages.offstage, why: "is an offstage model call, and offstage is closed" })
  return { plan: { stages, from } as ExecutionPlan, unmet }
}

/** The story's policy as the last pass over a plan: it only closes. A stage the story says `false` is closed, and so
 *  is every stage that stood on one it closed, on the same ground the plan was resolved on (a closed offstage closes
 *  dream; a closed narrate, the prose polish, record and theater read unless the turn supplies its own). Every reading
 *  of the story's clamp goes through here: a turn's plan, and a frozen one run again in place (pipeline/plans.ts). */
export const closedBy = (plan: ExecutionPlan, story: PipelinePolicy | undefined, supplied: Supplied = {}) =>
  settle((s) => (story?.[s] === false ? ["story", false] : [plan.from[s], plan.stages[s]]), supplied).plan

/** Intent, then the story's closing pass; `refused` names the first stage the command asked for and cannot have
 *  whatever the story says. */
const resolved = (input: PlanInput, knots: PipelinePolicy): { plan: ExecutionPlan; refused?: Rejected } => {
  const opened = input.story && Object.fromEntries(Object.entries(input.story).filter(([, v]) => v === true))
  const layers: readonly [PlanSource, PipelinePolicy | undefined][] = [
    ["story", opened],
    ["command", input.command],
    ["knot", knots],
    ["card", input.card],
    ["default", DEFAULT_RP_POLICY],
  ]
  const want: Want = (stage) =>
    layers.flatMap(([s, p]) => (p?.[stage] === undefined ? [] : [[s, p[stage]] as const]))[0]
  const supplied = input.supplied ?? {}
  const intent = settle(want, supplied)
  const asked = PIPELINE_STAGES.find(
    (s) => input.command?.[s] === true && input.story?.[s] !== false && intent.unmet[s] !== undefined,
  )
  const plan = closedBy(intent.plan, input.story, supplied)
  return { plan, ...(asked && { refused: new Rejected({ message: intent.unmet[asked]! }) }) }
}
