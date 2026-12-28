import type { ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import type { WorkContract } from "./definition.ts"

/** A loop's budget: what the work declares, over what its runner gives a work that declares nothing. */
export const loopBudget = <D extends ToolLoopBudget>(
  { budget, completion }: WorkContract,
  defaults: D,
): D & ToolLoopBudget => ({
  ...defaults,
  ...("exploration" in completion && completion.exploration && { maxSteps: completion.exploration.maxSteps }),
  ...(budget.activeMs && { maxActiveComputeMs: budget.activeMs }),
  // each request is held to it as well as their sum. Only a declared one: reasoning counts against a request's limit
  ...(budget.outputTokens && { maxOutputTokens: budget.outputTokens, maxTotalOutputTokens: budget.outputTokens }),
  ...(budget.identicalToolSteps && { maxIdenticalToolSteps: budget.identicalToolSteps }),
})
