// The turn's plan (#348 FR-4 / DP-4): which stages one turn runs, resolved once and frozen before any model is called.
// Pure: it reads declared intents and what the turn itself establishes, never a model, a store or the clock.
import { Result, Schema, SchemaGetter } from "effect"
import { ExternalMcpId } from "./external-mcp-id.ts"
import { Rejected } from "./rejected.ts"
import type { KnotId } from "./storybook.ts"

export const ExecutionMode = Schema.Literals(["direct", "agent"])
export type ExecutionMode = typeof ExecutionMode.Type

export const StagePolicyValue = Schema.Union([Schema.Literal(false), ExecutionMode])
export type StagePolicyValue = typeof StagePolicyValue.Type

export const StageSwitch = Schema.Union([Schema.Boolean, ExecutionMode]).pipe(
  Schema.decodeTo(StagePolicyValue, {
    decode: SchemaGetter.transform((v) => (v === true ? ("direct" as const) : v)),
    encode: SchemaGetter.transform((v) => v),
  }),
)

export const EXECUTABLE_STAGES = ["lookup", "narrate", "polish", "record", "theater", "dream"] as const
export type ExecutableStage = (typeof EXECUTABLE_STAGES)[number]

export const ExternalMcpMount = Schema.Struct({
  serverId: ExternalMcpId,
  stages: Schema.optionalKey(Schema.Array(Schema.Literals(EXECUTABLE_STAGES))),
})
export const FrozenExternalMcpMount = /* @__PURE__ */ (() =>
  Schema.Struct({
    serverId: ExternalMcpId,
    stages: Schema.Array(Schema.Literals(EXECUTABLE_STAGES)),
    tools: Schema.Array(Schema.String),
    configRevision: Schema.String,
  }))()
const optionalStage = Schema.optionalKey(StageSwitch)
export const PipelinePolicy = Schema.Struct({
  externalMcp: Schema.optionalKey(Schema.Array(ExternalMcpMount)),
  lookup: optionalStage,
  narrate: optionalStage,
  polish: optionalStage,
  record: optionalStage,
  theater: optionalStage,
  /** The boolean gate for background calls, including dream. */
  offstage: Schema.optionalKey(Schema.Boolean),
  dream: optionalStage,
})
export type PipelinePolicy = typeof PipelinePolicy.Type
export type PipelineStage = Exclude<keyof PipelinePolicy, "externalMcp">

export const FrozenStageState = /* @__PURE__ */ Schema.Literals(["off", "direct", "agent"])
export type FrozenStageState = typeof FrozenStageState.Type

export const FrozenPlan = /* @__PURE__ */ (() =>
  Schema.Struct({
    externalMcp: Schema.optionalKey(Schema.Array(FrozenExternalMcpMount)),
    lookup: FrozenStageState,
    narrate: FrozenStageState,
    polish: FrozenStageState,
    record: FrozenStageState,
    theater: FrozenStageState,
    offstage: Schema.Boolean,
    dream: FrozenStageState,
  }))()
export type FrozenPlan = typeof FrozenPlan.Type

/** Lookup is an agent by default: what a turn needs is often named only in another entry's body, which a direct lookup
 *  never reads (#366). */
export const DEFAULT_FROZEN_PLAN = {
  lookup: "agent",
  narrate: "direct",
  polish: "direct",
  record: "direct",
  theater: "direct",
  offstage: true,
  dream: "direct",
} as const satisfies FrozenPlan

export type PlanSource = "default" | "card" | "knot" | "command" | "story" | "unmet" | "unasked"

export interface ExecutionPlan {
  readonly stages: FrozenPlan
  readonly from: Readonly<Record<PipelineStage, PlanSource>>
}

export const PIPELINE_STAGES = /* @__PURE__ */ Object.keys(DEFAULT_FROZEN_PLAN) as readonly PipelineStage[]
/** An active knot as the plan reads it (a `StorybookKnot` fits). */
export interface KnotPolicy {
  readonly id: KnotId
  readonly pipeline?: PipelinePolicy
}

export interface PolicyConflict {
  readonly stage: PipelineStage
  readonly left: KnotId
  readonly right: KnotId
}

export const mergeKnotPolicies = (
  knots: readonly KnotPolicy[],
): { policy: PipelinePolicy; conflicts: readonly PolicyConflict[] } => {
  const ordered = [...knots].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const policy: PipelinePolicy = {}
  const conflicts: PolicyConflict[] = []
  for (const stage of PIPELINE_STAGES) {
    const first = ordered.find((k) => k.pipeline?.[stage] !== undefined)
    if (!first) continue
    const value = first.pipeline?.[stage]
    const other = ordered.find((k) => k.pipeline?.[stage] !== undefined && k.pipeline[stage] !== value)
    if (other) conflicts.push({ stage, left: first.id, right: other.id })
    else Object.assign(policy, { [stage]: value })
  }
  return { policy, conflicts }
}

const conflictMessage = (c: PolicyConflict) =>
  `storybook knots ${c.left} and ${c.right} are active together and disagree on ${c.stage}`

export interface PlanInput {
  /** Whether the model lookup runs on can call tools (absent: it can). Without them an undeclared lookup is direct; a
   *  declared mode stands. */
  readonly lookupTools?: boolean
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

/** Resolve declarations over already merged knots. No particular turn, supplied prose or facts are assumed. */
export const resolvePolicy = (input: {
  readonly story?: PipelinePolicy | null
  readonly command?: PipelinePolicy
  readonly knot?: PipelinePolicy
  readonly card?: PipelinePolicy
  readonly lookupTools?: boolean
}) => {
  const sources = ["story", "command", "knot", "card"] as const
  const stages: { -readonly [K in PipelineStage]: FrozenPlan[K] } = { ...DEFAULT_FROZEN_PLAN }
  if (input.lookupTools === false) stages.lookup = "direct"
  const from = {} as Record<PipelineStage, (typeof sources)[number] | "default">
  for (const stage of PIPELINE_STAGES) {
    const source = sources.find((key) => input[key]?.[stage] !== undefined)
    from[stage] = source ?? "default"
    if (!source) continue
    const policy = input[source]!
    if (stage === "offstage") stages.offstage = policy.offstage!
    else stages[stage] = policy[stage]! || "off"
  }
  return { stages, from } as const
}

/** Resolves the frozen plan in two passes. The first is intent: per stage the first declared of the story’s explicit mode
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
 *  rewrite of prose the caller supplied, is not what an undeclared stage should do; any declared mode is honoured.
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
export const standingPlan = (input: Omit<PlanInput, "command" | "supplied">): StandingPlan => standingLayers(input).plan

/** A story editor needs the underlying declarations even when the story overrides them or the plan is unmet. */
export const standingLayers = (input: Omit<PlanInput, "command" | "supplied">) => {
  const merged = mergeKnotPolicies(input.knots ?? [])
  const plan: StandingPlan = merged.conflicts.length
    ? { conflict: merged.conflicts[0] }
    : resolved(input, merged.policy).plan
  const pipeline: PipelinePolicy = { ...input.card, ...merged.policy }
  return { plan, ...(Object.keys(pipeline).length && { pipeline }) }
}

type Supplied = NonNullable<PlanInput["supplied"]>
type Want = (stage: PipelineStage) => readonly [PlanSource, boolean | ExecutionMode | "off"]

/** The one pass: every stage at the value `want` gives it, on only where what it works on holds, in the order a stage's
 *  ground is decided by the ones before it. `unmet` names each stage wanted without its ground, and why. */
const settle = (want: Want, supplied: Supplied) => {
  const stages: { -readonly [K in PipelineStage]: FrozenPlan[K] } = { ...DEFAULT_FROZEN_PLAN }
  const from = {} as Record<PipelineStage, PlanSource>
  const unmet: Partial<Record<PipelineStage, string>> = {}
  const decide = (stage: PipelineStage, { met = true, why = "", idle = false } = {}) => {
    const [by, wanted] = want(stage)
    const enabled = wanted !== false && wanted !== "off"
    const lacks = enabled && !met
    const unasked = enabled && by === "default" && idle
    if (lacks) unmet[stage] = `${stage} ${why}`
    const open = enabled && !lacks && !unasked
    if (stage === "offstage") stages.offstage = open
    else stages[stage] = open ? (wanted === "agent" ? "agent" : "direct") : "off"
    from[stage] = lacks ? "unmet" : unasked ? "unasked" : by
  }
  decide("narrate", { met: !supplied.prose, why: "has nothing to write: the command supplies its prose" })
  const narrated = stages.narrate !== "off"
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
  const opened = input.story && Object.fromEntries(Object.entries(input.story).filter(([, v]) => v !== false))
  const { command, card, lookupTools } = input
  const policy = resolvePolicy({ story: opened, command, knot: knots, card, lookupTools })
  const supplied = input.supplied ?? {}
  const intent = settle((s) => [policy.from[s], policy.stages[s]], supplied)
  const asked = PIPELINE_STAGES.find(
    (s) => !!input.command?.[s] && input.story?.[s] !== false && intent.unmet[s] !== undefined,
  )
  const plan = closedBy(intent.plan, input.story, supplied)
  return { plan, ...(asked && { refused: new Rejected({ message: intent.unmet[asked]! }) }) }
}
