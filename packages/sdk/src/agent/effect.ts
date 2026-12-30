// A role on its own, the Effect face: one work of a built-in role, a card's or the caller's own, run on materials the
// caller words, with the settings and the Hat it should have here. The role is plain data (`AgentDefinition`, and an
// `AgentDelta` over it), so what runs on the caller's model runs the same on a tavern; tools, a check of the answer, a
// mailbox and a listener are the caller's code and stay in process.
import * as Prompt from "@effect-tavern/runtime/src/capabilities/agent-prompt.ts"
import * as Agent from "@effect-tavern/runtime/src/capabilities/agent.ts"
import type { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { Check, ReadonlyEvidence } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Effect, Schema, Stream } from "effect"
import type { ModelCall } from "../asking.ts"
import { pure, type PureCall } from "../run.ts"
import { following, whole, type Frame } from "../streaming.ts"

// the roles that ship: the four a tavern runs on, and the companions beside them (`HOUSE_AGENTS` is both)
export { COMPANION_AGENTS, HOUSE_AGENTS } from "@effect-tavern/runtime/src/agents/companions.ts"
// a role as data, the player's settings on it, and what the two come to
export {
  assignModel,
  BUILTIN_AGENTS,
  editWorks,
  fillModel,
  languageWorks,
  normalizeDelta,
  overlayDelta,
  resolveAgents,
  resolveWork,
} from "@effect-tavern/runtime/src/agents/index.ts"
export { AgentDefinition, AgentDelta } from "@effect-tavern/runtime/src/agents/index.ts"
export type {
  AgentDeltas,
  CapabilityPack,
  Check,
  Completion,
  InstructionProjection,
  KnowledgeMode,
  PromptPart,
  ReadonlyEvidence,
  ResolvedAgent,
  ResolvedWork,
  WorkContract,
  WorkDelta,
} from "@effect-tavern/runtime/src/agents/index.ts"
export type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
// the document it reads, piece by piece
export type { MessageTrace, OmittedItem, SourceRef } from "@effect-tavern/runtime/src/trace.ts"
// the loop, from outside
export { makeAgentMailbox } from "@effect-tavern/runtime/src/agent-core/mailbox.ts"
export type { AgentMailbox, ToolProgress } from "@effect-tavern/runtime/src/agent-core/types.ts"
export { agentTool, type AgentTool, type ToolContext } from "./tool.ts"

/** The loop as it goes: its requests, their text, its tool calls and their progress, what the mailbox put in. */
export type AgentEvent = Agent.RoleEvent
/** What a call in process may hand in beside its check. */
export type AgentHandles = Omit<Agent.AgentHandles, "validate">
/** Which role, which of its works, and what it works from; `outputSchema` when it answers in JSON, `decide` when it
 *  decides. The handles are for a call in process. */
export type AgentRunInput = typeof Agent.AgentRunInput.Encoded & AgentHandles & { readonly validate?: undefined }
/** The same with a check of its JSON answer: synchronous, and what it takes the answer as is the run's `value`. In a
 *  loop a refusal goes back to the model to put right; in one request it fails the call. */
export type CheckedAgentRunInput<Accepted> = typeof Agent.AgentRunInput.Encoded &
  AgentHandles & { readonly validate: (value: Schema.Json, evidence: ReadonlyEvidence) => Check<Accepted> }
/** What the work ended in, by `kind`, with the request it opened with and what it used. */
export type AgentRunOutput<Accepted = Schema.Json> = Agent.AgentRunOutput<Accepted>
export type AgentFrame<Accepted = Schema.Json> = Frame<AgentRunOutput<Accepted>>
/** The request a run opened with: its messages, where each part came from, and what was left out and why. */
export type PromptDocument = Agent.SentPrompt
export type AgentPromptInput = typeof Prompt.AgentPromptInput.Encoded
export type CompiledAgentPrompt = Prompt.CompiledAgentPrompt

const HANDLES = new Set<string>(["tools", "validate", "mailbox", "onEvent"] satisfies (keyof Agent.AgentHandles)[])
const handle = (key: string, value: unknown) => HANDLES.has(key) && value !== undefined

/** Runs the work to its end. The work stands alone: no story, no node and no media lease is made for it, so a media
 *  companion answers with what its own `tools` gave, and what a story shows is made by the story's commands
 *  (`@effect-tavern/sdk/story`). A JSON answer is JSON until a `validate` says what it is. */
export const runAgent = whole(Agent.agentRunOp, handle) as {
  <Accepted>(call: CheckedAgentRunInput<Accepted> & ModelCall): Effect.Effect<AgentRunOutput<Accepted>, CapabilityError>
  (call: AgentRunInput & ModelCall): Effect.Effect<AgentRunOutput, CapabilityError>
}

/** Runs the work as `runAgent` does, each piece of its text as it is written, then what it ended in. */
export const streamAgent = following(Agent.agentRunOp, handle) as {
  <Accepted>(call: CheckedAgentRunInput<Accepted> & ModelCall): Stream.Stream<AgentFrame<Accepted>, CapabilityError>
  (call: AgentRunInput & ModelCall): Stream.Stream<AgentFrame, CapabilityError>
}

/** The document the work would read, with no model asked: what would be sent, where each part came from, what was left
 *  out, and what the role itself is told. */
export const compileAgentPrompt: (
  call: AgentPromptInput & PureCall,
) => Effect.Effect<CompiledAgentPrompt, CapabilityError> = pure(Prompt.promptAgentOp)
