export * from "./definition.ts"
export { BUILTIN_AGENTS } from "./builtin.ts"
export { assignModel, editWorks, fillModel, languageWorks, normalizeDelta, overlayDelta } from "./delta.ts"
export {
  agentIdOf,
  cardAgents,
  isBuiltinRole,
  isCardRole,
  isCompanion,
  isShippedCompanion,
  resolveAgents,
  resolveWork,
  type ResolvedAgent,
  type ResolvedWork,
} from "./resolve.ts"
export { deltaProblems, type RoleReferences } from "./check.ts"
export { capabilitiesFor, type InvocationGrants } from "./capabilities.ts"
export { loopBudget } from "./budget.ts"
export {
  layoutText,
  userAdditions,
  type InstructionPart,
  type InstructionPartKind,
  type InstructionProjection,
  type PromptLayout,
} from "./instructions.ts"
export * from "./question.ts"
export { openHandle, invocationCadence, type AgentHandle, type PreparedInvocation } from "./handle.ts"
