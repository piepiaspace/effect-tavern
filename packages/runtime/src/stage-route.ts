// What a stage runs on, off the routing row (session.ts `Routing`): the server binds it and the settings page draws it
// by this one rule. The stages that write follow the main model and its hat; the ones that look up, settle and direct
// follow the secondary model and its hat, each of which is the main one's while unset. A stage's own stands over both.
import type { HatId } from "./ids.ts"
import type { Pair, RouteStage, Routing } from "./session.ts"

export const WRITING_STAGES = ["narrate", "polish", "author"] as const satisfies readonly RouteStage[]
export const BACKGROUND_STAGES = ["lookup", "record", "direct"] as const satisfies readonly RouteStage[]

const background: ReadonlySet<RouteStage> = new Set(BACKGROUND_STAGES)
/** Whether a stage follows the secondary model rather than the main one. */
export const inBackground = (stage: RouteStage): boolean => background.has(stage)

export const stagePair = (r: Routing, stage: RouteStage): Pair | undefined =>
  r.stages?.[stage] ?? (inBackground(stage) ? r.secondary : undefined) ?? r.default

/** The hat a stage wears; null, at the stage or on the secondary model, is none. `stageHats` stand only by stage. Its
 *  direct calls send it; an agent's never do (pipeline/calls.ts `native`). */
export const stageHat = (r: Routing, stage: RouteStage): HatId | undefined => {
  const own = r.stages && r.stageHats?.[stage]
  const worn = own === undefined && inBackground(stage) ? r.secondaryHat : own
  return worn === null ? undefined : (worn ?? r.hat)
}
