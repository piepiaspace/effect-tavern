import { loopRefusal, roleForWork, storyForm, type ResolvedAgents, type StoryWork } from "../story-agents.ts"
// A story's plans (plan.ts): a turn's, over the knots its pre leaves active; the plan at a node already landed, for
// the work that follows it outside its turn; and the plan a line at the head would freeze, for a reader to show.
import { Result } from "effect"
import type { Card } from "../card.ts"
import type { Derived } from "../derived.ts"
import type { NodeId } from "../ids.ts"
import { suppliedBy } from "../journal.ts"
import {
  DEFAULT_FROZEN_PLAN,
  EXECUTABLE_STAGES,
  type ExecutableStage,
  type StageExecution,
  resolvePlan,
  standingLayers,
  type ExecutionPlan,
  type PipelinePolicy,
  type PlanInput,
} from "../plan.ts"
import { Rejected } from "../rejected.ts"
import type { KnotId } from "../storybook.ts"
import type { Scene } from "./scene.ts"
import type { ModelServices } from "./calls.ts"
import type { Routes } from "./routes.ts"
import type { StoryLog } from "./story.ts"

/** The work a stage's calls do. */
const workOfStage = (stage: ExecutableStage): StoryWork => (stage === "theater" ? "product" : stage)

/** Freeze the work's actual protocol separately from the five policy layers. */
export const storyExecution = ({
  tools,
  sandbox,
  agents,
}: {
  /** Whether a work's model takes tools; asked only of a work that would use them. */
  readonly tools: (work: StoryWork) => boolean
  readonly sandbox: boolean
  readonly agents?: ResolvedAgents
}): StageExecution =>
  Object.fromEntries(
    EXECUTABLE_STAGES.map((stage) => {
      const work = workOfStage(stage)
      return [stage, storyForm(work, roleForWork(work, agents), { sandbox, tools: () => tools(work) })]
    }),
  )

/** An in-process host's forms, read off its models. A state with nothing in it asks no record model. */
export const executionOf = (
  routes: Routes,
  sandbox: boolean,
  agents: ResolvedAgents,
  hasState: boolean,
): StageExecution =>
  storyExecution({
    sandbox,
    agents,
    tools: (work) => (work === "record" && !hasState) || routes.takesTools(work),
  })

const CLOSED: ExecutionPlan["stages"] = {
  lookup: "off",
  narrate: "off",
  polish: "off",
  record: "off",
  theater: "off",
  offstage: false,
  dream: "off",
}

export const plansFor = (
  scene: Scene,
  story: StoryLog,
  derived: Derived,
  runtime: {
    /** The card in force for this run (frozen at run entry). */
    readonly card: () => Card
    readonly freeze: (plan: ExecutionPlan) => ExecutionPlan
    readonly execution: () => StageExecution
    readonly models: Pick<ModelServices, "agents">
    readonly routes: Routes
  },
) => {
  const { routes, models } = runtime
  /** The card's pipeline layer. */
  const layers = (): { card?: PipelinePolicy } => {
    const card = runtime.card().pipeline
    return card ? { card } : {}
  }
  const knotsOf = (ids: readonly KnotId[]) => (scene.card.storybook?.knots ?? []).filter((k) => ids.includes(k.id))
  /** A turn's plan over the knots active once its pre has settled. */
  const planOf = ({
    command,
    knots,
    supplied,
  }: {
    readonly command?: PipelinePolicy
    readonly knots: readonly KnotId[]
    readonly supplied: NonNullable<PlanInput["supplied"]>
  }) =>
    resolvePlan({
      ...(command && { command }),
      knots: knotsOf(knots),
      ...layers(),
      execution: runtime.execution(),
      supplied,
    }).pipe(Result.map(runtime.freeze))
  /** Why the narration a run is about to ask for cannot be written: a loop, on a model that takes no tools. Asked before
   *  the run's lookup, of a plan that narrates; a plan itself never fails for it, and a turn that writes no prose of its
   *  own goes through (narration.ts). */
  const unwritable = (stages: ExecutionPlan["stages"]): Rejected | undefined => {
    if (stages.narrate !== "agent" || routes.takesTools("narrate")) return undefined
    return loopRefusal(roleForWork("narrate", models.agents?.()), "narrate")
  }
  /** The plan as it stands at a landed node, for the work that follows it outside its turn (motifs, a dream, a stage
   *  run again): its command's stages over the knots active there and the layers as they are now, so
   *  the player's switch, closed since, closes it at once. A plan the knots there refuse closes everything. */
  const planAt = (id: NodeId): ExecutionPlan["stages"] => {
    if (!story.held.log.nodes.has(id)) return CLOSED
    const t = story.turnOf(id)
    const prose = suppliedBy(t)
    const knots = derived.at(story.chain(id)).activeKnots()
    const r = planOf({
      ...(t.commandStages && { command: t.commandStages }),
      knots,
      supplied: { ...(prose && { prose }), ...(t.facts !== undefined && { facts: true }) },
    })
    return Result.isSuccess(r) ? r.success.stages : CLOSED
  }
  /** `planAt` for a stage a player asks for there: closed for the turns that pass, it still runs in the form it has now. */
  const askedAt = (id: NodeId, stage: "polish" | "record" | "theater" | "dream"): ExecutionPlan["stages"] => {
    const stages = planAt(id)
    if (stages[stage] !== "off") return stages
    return { ...stages, [stage]: runtime.execution()[stage] ?? DEFAULT_FROZEN_PLAN[stage] }
  }
  /** A node's frozen plan as it stands now, for its turn run again in place (a narrate retry): a loop whose model has
   *  lost its tool calls since is asked for in one request (its prose is refused instead: `unwritable`). Nothing else
   *  of it moves. A frozen plan is the turn's own: none of its stages is a default's to reconsider. */
  const standing = (frozen: ExecutionPlan["stages"]): ExecutionPlan["stages"] => {
    const stages = { ...frozen }
    for (const stage of EXECUTABLE_STAGES)
      if (stage !== "narrate" && stages[stage] === "agent" && !routes.takesTools(workOfStage(stage)))
        stages[stage] = "direct"
    return stages
  }
  /** The plan a player's line at `id` (the head; null, an empty story) would freeze now, before its pre moves
   *  anything: the knots active there and the card as it stands. What a story's view shows; a turn resolves its own,
   *  and the event that carries it says what it froze. */
  const ahead = (id: NodeId | null) =>
    standingLayers({
      knots: knotsOf(derived.at(story.chain(id)).activeKnots()),
      ...layers(),
      execution: runtime.execution(),
    })
  return { planOf, planAt, askedAt, standing, unwritable, ahead }
}
