// A story's plans (plan.ts): a turn's, over the knots its pre leaves active, and the plan at a node already landed, for
// the work that follows it outside its turn.
import { Result } from "effect"
import type { Card } from "../card.ts"
import type { Derived } from "../derived.ts"
import type { NodeId } from "../ids.ts"
import { suppliedBy } from "../journal.ts"
import { resolvePlan, type ExecutionPlan, type PipelinePolicy, type PlanInput } from "../plan.ts"
import { Rejected } from "../rejected.ts"
import type { KnotId } from "../storybook.ts"
import type { Scene } from "./scene.ts"
import type { StoryLog } from "./story.ts"

const CLOSED: ExecutionPlan["stages"] = {
  lookup: false,
  narrate: false,
  polish: false,
  record: false,
  theater: false,
  offstage: false,
  dream: false,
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
  },
) => {
  /** The card's and the story's layers of the plan, as they stand now. */
  const layers = (): { card?: PipelinePolicy; story?: PipelinePolicy } => {
    const card = runtime.card().pipeline
    const story = runtime.story?.()
    return { ...(card && { card }), ...(story && { story }) }
  }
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
      knots: (scene.card.storybook?.knots ?? []).filter((k) => knots.includes(k.id)),
      ...layers(),
      supplied,
    })
  /** The plan as it stands at a landed node, for the work that follows it outside its turn (motifs, the handoff, a
   *  dream, a stage run again): its command's stages over the knots active there and the layers as they are now, so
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
  /** The story's own `false` for a stage a player asks to run on a node: the outer clamp holds there too. */
  const clamped = (stage: "narrate" | "polish" | "record" | "theater") =>
    layers().story?.[stage] === false ? new Rejected({ message: `the story's policy closes ${stage}` }) : undefined
  /** A node's frozen plan as it stands now, for its turn run again in place (a narrate retry): what the story's
   *  policy has closed since is closed; nothing else of it moves. */
  const standing = (frozen: Required<PipelinePolicy>): ExecutionPlan["stages"] => {
    const story = layers().story
    const out = { ...frozen }
    for (const k of Object.keys(out) as (keyof typeof out)[]) if (story?.[k] === false) out[k] = false
    return out
  }
  return { planOf, planAt, clamped, standing }
}
