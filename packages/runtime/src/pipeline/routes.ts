// What is known of a work's model before anything is asked of it: whether it has one, and whether that takes tools. A
// plan's forms and the background passes read this and open no connection. A host with its connections indexed lends
// `route`; an in-process one has only its models to look at.
import { NoModel } from "@effect-tavern/provider/src/connection-errors.ts"
import { agentOfWork, phaseOfWork, type StoryWork } from "../story-agents.ts"
import type { ModelServices } from "./calls.ts"

/** A work's model as its settings alone describe it. */
export interface WorkRoute {
  readonly tools: boolean
}

export const routesOf = ({ model, route }: Pick<ModelServices, "model" | "route">) => {
  const read = (work: StoryWork, agent: string = agentOfWork(work)): WorkRoute | undefined => {
    if (route) return route(agent, work)
    try {
      return { tools: model(phaseOfWork(work), undefined, work, agent).tools !== false }
    } catch (cause) {
      // a connection that cannot be opened is there all the same: the call that needs it says what is wrong with it
      return cause instanceof NoModel ? undefined : { tools: true }
    }
  }
  return {
    /** Whether the work has a model to run on. */
    bound: (work: StoryWork, agent?: string): boolean => read(work, agent) !== undefined,
    /** Whether the work's model can loop. A work with none counts as able, and its call says what is missing. */
    takesTools: (work: StoryWork, agent?: string): boolean => read(work, agent)?.tools ?? true,
  }
}
export type Routes = ReturnType<typeof routesOf>
