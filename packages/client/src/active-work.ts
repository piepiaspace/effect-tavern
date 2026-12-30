// What a story's stages, outputs and companions would do by themselves on its next turns, and which of it has no model to
// run on. The Writing page says so beside each stage and as one list (writing.tsx), the play sheet as a list alone.
import type { CardView } from "@effect-tavern/runtime/src/library.ts"
import { type PipelinePolicy, type PipelineStage, standingPlan } from "@effect-tavern/runtime/src/plan.ts"
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { lacksModel, type RoleTask, roleOf, stageTask, type TaskRef, theaterTask } from "./agents.ts"
import { productMode } from "./pack.ts"

type Theater = CardView["layer"]["theaters"][number]

/** The tasks each stage asks of a model when it runs. A stage with nothing to ask has none: a card with no state settles
 *  none, and a pack that lets repeats be checks no imagery. `isOn`: whether an output is on, as the page shows it. */
export const stageWork = (
  view: CardView,
  isOn: (theater: Theater) => boolean = (p) => p.on !== false,
): Readonly<Record<PipelineStage, readonly TaskRef[]>> => ({
  narrate: [stageTask("narrate")],
  lookup: [stageTask("lookup")],
  polish: [stageTask("polish")],
  record: view.state ? [stageTask("record")] : [],
  theater: view.layer.theaters
    .filter((p) => isOn(p) && productMode(p) !== "manual")
    .map((p) => theaterTask(p, view.id)),
  offstage: view.layer.polish?.echo === false ? [] : [stageTask("offstage")],
  dream: [stageTask("dream")],
})

/** Every task the story's next turns would start and that has no model, each once: its open stages', and its mounted
 *  companions', who work offstage. */
export const unsetWork = (
  roles: readonly ResolvedAgent[],
  view: CardView,
  story: { readonly policy?: PipelinePolicy | null; readonly media: readonly string[] },
  isOn?: (theater: Theater) => boolean,
): readonly RoleTask[] => {
  const plan = standingPlan({ card: view.pipeline, story: story.policy ?? undefined })
  if (!("stages" in plan)) return []
  const { stages } = plan
  const runs = (stage: PipelineStage) => (stage === "offstage" ? stages.offstage : stages[stage] !== "off")
  const work = stageWork(view, isOn)
  const tasks = [
    ...(Object.keys(work) as PipelineStage[]).filter(runs).flatMap((stage) => work[stage]),
    ...(stages.offstage ? story.media.map((agent) => ({ agent, work: "media" })) : []),
  ].filter((task) => lacksModel(roles, task))
  return tasks
    .filter((task, i) => tasks.findIndex((x) => x.agent === task.agent && x.work === task.work) === i)
    .flatMap(({ agent, work: name }) => {
      const role = roleOf(roles, agent)
      return role ? [{ role, work: name }] : []
    })
}
