// A role on its own as plain calls: a promise of what its work ended in, or its frames as an async iterable (each piece
// of text as it is written, then the output). Either rejects with (or throws) a `CapabilityError`.
import type { ModelCall } from "../asking.ts"
import { plain, plainPure, type Cancel } from "../run.ts"
import { iterated } from "../streaming.ts"
import * as E from "./effect.ts"
import type {
  AgentFrame,
  AgentPromptInput,
  AgentRunInput,
  AgentRunOutput,
  CheckedAgentRunInput,
  CompiledAgentPrompt,
} from "./effect.ts"

export {
  AgentDefinition,
  AgentDelta,
  agentTool,
  assignModel,
  BUILTIN_AGENTS,
  COMPANION_AGENTS,
  editWorks,
  fillModel,
  HOUSE_AGENTS,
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
  CheckedAgentRunInput,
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

/** Runs one work of a role to its end. The work stands alone: no story, no node and no media lease is made for it, so a
 *  media companion answers with what its own `tools` gave, and what a story shows is made by the story's commands
 *  (`@effect-tavern/sdk/story`). A JSON answer is JSON until a `validate` says what it is. */
export const runAgent = plain(E.runAgent) as {
  <Accepted>(call: CheckedAgentRunInput<Accepted> & ModelCall & Cancel): Promise<AgentRunOutput<Accepted>>
  (call: AgentRunInput & ModelCall & Cancel): Promise<AgentRunOutput>
}

/** The same work as it goes. Stopping the iteration (a `break`) or aborting `signal` cancels it; an aborted iteration
 *  throws. */
export const streamAgent = ((call: AgentRunInput & ModelCall & Cancel) => iterated(E.streamAgent(call), call)) as {
  <Accepted>(call: CheckedAgentRunInput<Accepted> & ModelCall & Cancel): AsyncIterable<AgentFrame<Accepted>>
  (call: AgentRunInput & ModelCall & Cancel): AsyncIterable<AgentFrame>
}

/** The document the work would read, at once in process, a promise of it from a tavern. */
export const compileAgentPrompt = plainPure<AgentPromptInput, CompiledAgentPrompt>(E.compileAgentPrompt)
