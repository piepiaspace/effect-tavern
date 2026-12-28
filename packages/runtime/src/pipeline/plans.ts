import { agentIdOf, loopRefusal, roleForWork, storyForm, type ResolvedAgents } from "../story-agents.ts"
// A story's plans (plan.ts): a turn's, over the knots its pre leaves active; the plan at a node already landed, for
// the work that follows it outside its turn; and the plan a line at the head would freeze, for a reader to show.
import { Result } from "effect"
import type { Card } from "../card.ts"
import type { Derived } from "../derived.ts"
import type { NodeId } from "../ids.ts"
import { suppliedBy } from "../journal.ts"
import {
  closedBy,
  DEFAULT_FROZEN_PLAN,
  EXECUTABLE_STAGES,
  type ExecutableStage,
  type StageExecution,
  PIPELINE_STAGES,
  resolvePlan,
  standingLayers,
  type ExecutionPlan,
  type FrozenPlan,
  type PipelinePolicy,
  type PlanInput,
} from "../plan.ts"
import { Rejected } from "../rejected.ts"
import type { Phase } from "../session.ts"
import type { KnotId } from "../storybook.ts"
import type { Theater } from "../theater.ts"
import type { Scene } from "./scene.ts"
import type { ModelServices } from "./calls.ts"
import type { StoryLog } from "./story.ts"

/** Freeze the work's actual protocol separately from the five policy layers. */
export const storyExecution = ({
  tools,
  sandbox,
  agents,
}: {
  /** Whether a stage's model takes tools; asked only of a stage that would use them. */
  readonly tools: (stage: ExecutableStage) => boolean
  readonly sandbox: boolean
  readonly agents?: ResolvedAgents
}): StageExecution =>
  Object.fromEntries(
    EXECUTABLE_STAGES.map((stage) => {
      const work = stage === "theater" ? "product" : stage
      return [stage, storyForm(work, roleForWork(work, agents), { sandbox, tools: () => tools(stage) })]
    }),
  )

/** In-process hosts without cached connection metadata only need to inspect models that might use tools.
 * A missing binding is reported on the actual call, never while reading a plan. */
export const executionOf = (
  model: ModelServices["model"],
  sandbox: boolean,
  agents: ResolvedAgents,
  hasState: boolean,
): StageExecution =>
  storyExecution({
    sandbox,
    agents,
    tools: (stage) => {
      return (stage === "record" && !hasState) || stageTakesTools(model, stage)
    },
  })

const stageTakesTools = (model: ModelServices["model"], stage: ExecutableStage) => {
  const slot = stage === "dream" ? "direct" : stage === "theater" ? "record" : stage
  return takesTools(model, slot, stage === "theater" ? "product" : stage)
}

/** The form each theater with a role of its own runs in: that role's, on that role's model. */
const productForms = (
  theaters: readonly Theater[],
  { model, agents, cardId }: Pick<ModelServices, "model" | "agents" | "cardId">,
): FrozenPlan["products"] => {
  const forms = theaters.flatMap((t) => {
    if (t.agentRef === undefined) return []
    const id = agentIdOf(t.agentRef, cardId)
    const tools = () => takesTools(model, "record", "product", id)
    return [[t.id, storyForm("product", roleForWork("product", agents?.(), id), { tools })] as const]
  })
  return forms.length ? Object.fromEntries(forms) : undefined
}

/** Whether the work's model can loop. A missing model is reported on the actual call, if the work ever makes one. */
const takesTools = (model: ModelServices["model"], phase: Phase, work: string, agentRef?: string): boolean => {
  try {
    return model(phase, undefined, work, agentRef).tools !== false
  } catch {
    return true
  }
}

const FROZEN = Object.fromEntries(PIPELINE_STAGES.map((s) => [s, "command"])) as ExecutionPlan["from"]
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
    /** The story's policy: the player's outer clamp. */
    readonly story?: () => PipelinePolicy | undefined
    /** The card as it stands now (its latest version): work outside a turn reads an edit made since it began. */
    readonly card: () => Card
    readonly freeze: (plan: ExecutionPlan) => ExecutionPlan
    readonly execution: () => StageExecution
    readonly models: Pick<ModelServices, "model" | "agents" | "cardId">
  },
) => {
  const withProducts = (stages: ExecutionPlan["stages"]): ExecutionPlan["stages"] => {
    const products = stages.theater === "off" ? undefined : productForms(scene.theaters, runtime.models)
    return products ? { ...stages, products } : stages
  }
  const freeze = (plan: ExecutionPlan) => runtime.freeze({ ...plan, stages: withProducts(plan.stages) })
  /** The card's layer as it stands now under the story's policy `story`. */
  const layersOf = (story: PipelinePolicy | undefined): { card?: PipelinePolicy; story?: PipelinePolicy } => {
    const card = runtime.card().pipeline
    return { ...(card && { card }), ...(story && { story }) }
  }
  /** The card's and the story's layers of the plan, as they stand now. */
  const layers = () => layersOf(runtime.story?.())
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
    }).pipe(Result.map(freeze))
  /** Why the narration a run is about to ask for cannot be written: a loop, on a model that takes no tools. Asked before
   *  the run's lookup, of a plan that narrates; a plan itself never fails for it, and a turn that writes no prose of its
   *  own goes through (narration.ts). */
  const unwritable = (stages: ExecutionPlan["stages"]): Rejected | undefined => {
    const { model, agents } = runtime.models
    if (stages.narrate !== "agent" || takesTools(model, "narrate", "narrate")) return undefined
    return loopRefusal(roleForWork("narrate", agents?.()), "narrate")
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
    return withProducts({ ...stages, [stage]: runtime.execution()[stage] ?? DEFAULT_FROZEN_PLAN[stage] })
  }
  /** The story's own `false` for a stage a player asks to run on a node: the outer clamp holds there too. */
  const clamped = (stage: "narrate" | "polish" | "record" | "theater") =>
    layers().story?.[stage] === false ? new Rejected({ message: `the story's policy closes ${stage}` }) : undefined
  /** A node's frozen plan as it stands now, for its turn run again in place (a narrate retry): the story's closing pass
   *  over it (plan.ts `closedBy`), so what the story's policy has closed since is closed, with what stood on it;
   *  and a loop whose model has lost its tool calls since is asked for in one request (its prose is refused instead: `unwritable`).
   *  Nothing else of it moves. A frozen plan is the turn's own: none of its stages is a default's to reconsider. */
  const standing = (frozen: ExecutionPlan["stages"]): ExecutionPlan["stages"] => {
    const { model, cardId } = runtime.models
    const stages = { ...closedBy({ stages: frozen, from: FROZEN }, layers().story).stages }
    for (const stage of EXECUTABLE_STAGES)
      if (stage !== "narrate" && stages[stage] === "agent" && !stageTakesTools(model, stage)) stages[stage] = "direct"
    const products = Object.entries(stages.products ?? {}).map(([id, form]) => {
      const ref = scene.theaters.find((t) => t.id === id)?.agentRef
      const loops = form === "agent" && takesTools(model, "record", "product", ref && agentIdOf(ref, cardId))
      return [id, loops ? "agent" : "direct"] as const
    })
    return products.length ? { ...stages, products: Object.fromEntries(products) } : stages
  }
  /** The plan a player's line at `id` (the head; null, an empty story) would freeze now, before its pre moves
   *  anything: the knots active there, the card as it stands and the story's policy as the caller read it. What a
   *  story's view shows; a turn resolves its own, and the event that carries it says what it froze. */
  const ahead = (id: NodeId | null, policy: PipelinePolicy | undefined) =>
    standingLayers({
      knots: knotsOf(derived.at(story.chain(id)).activeKnots()),
      ...layersOf(policy),
      execution: runtime.execution(),
    })
  return { planOf, planAt, askedAt, clamped, standing, unwritable, ahead }
}
