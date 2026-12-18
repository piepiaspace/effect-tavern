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
    /** The story's stored dreaming switch (library.ts `story.dreaming`); null or none follows the card. */
    readonly dreaming?: () => boolean | null | undefined
    /** The card as it stands now (its latest version): work outside a turn reads an edit made since it began. */
    readonly card: () => Card
  },
) => {
  /** The card's and the story's layers of the plan. Until Cut 3 stores the story's policy and drops the old switches,
   *  the stored dreaming switches (`card.memory.dreaming`, `story.dreaming`) are read here, and only here, as their
   *  layer's `dream`. */
  const layers = () => {
    const card = runtime.card()
    const cardDream = card.memory?.dreaming
    const storyDream = runtime.dreaming?.() ?? undefined
    const story = runtime.story?.()
    return {
      card: cardDream === undefined ? card.pipeline : { ...card.pipeline, dream: card.pipeline?.dream ?? cardDream },
      story: storyDream === undefined ? story : { ...story, dream: story?.dream ?? storyDream },
    }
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
  const clamped = (stage: "polish" | "record" | "theater") =>
    layers().story?.[stage] === false ? new Rejected({ message: `the story's policy closes ${stage}` }) : undefined
  return { planOf, planAt, clamped }
}
