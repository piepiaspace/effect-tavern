// A role on its own as plain calls: a promise of what its work ended in, or its frames as an async iterable (each piece
// of text as it is written, then the output). Either rejects with (or throws) a `CapabilityError`.
import { Stream, type Schema } from "effect"
import type { ModelCall } from "../asking.ts"
import { plainPure, promised, type Cancel } from "../run.ts"
import * as E from "./effect.ts"
import type { AgentFrame, AgentPromptInput, AgentRunInput, AgentRunOutput, CompiledAgentPrompt } from "./effect.ts"

export {
  AgentDefinition,
  AgentDelta,
  agentTool,
  assignModel,
  BUILTIN_AGENTS,
  editWorks,
  fillModel,
  languageWorks,
  makeAgentMailbox,
  normalizeDelta,
  overlayDelta,
  resolveAgents,
  resolveWork,
} from "./effect.ts"
export type {
  AgentDeltas,
  AgentEvent,
  AgentFrame,
  AgentHandles,
  AgentMailbox,
  AgentPromptInput,
  AgentRunInput,
  AgentRunOutput,
  AgentTool,
  CapabilityPack,
  Check,
  CompiledAgentPrompt,
  Completion,
  Hat,
  InstructionProjection,
  KnowledgeMode,
  MessageTrace,
  OmittedItem,
  PromptDocument,
  PromptPart,
  ReadonlyEvidence,
  ResolvedAgent,
  ResolvedWork,
  SourceRef,
  ToolContext,
  ToolProgress,
  WorkContract,
  WorkDelta,
} from "./effect.ts"

/** Runs one work of a role to its end. */
export const runAgent = <Accepted = Schema.Json>(
  call: AgentRunInput<Accepted> & ModelCall & Cancel,
): Promise<AgentRunOutput<Accepted>> => promised(E.runAgent(call), call)

/** Stopping the iteration (a `break`) cancels the work. */
export const streamAgent = <Accepted = Schema.Json>(
  call: AgentRunInput<Accepted> & ModelCall,
): AsyncIterable<AgentFrame<Accepted>> => Stream.toAsyncIterable(E.streamAgent(call))

/** The document the work would read, at once in process, a promise of it from a tavern. */
export const compileAgentPrompt = plainPure<AgentPromptInput, CompiledAgentPrompt>(E.compileAgentPrompt)
