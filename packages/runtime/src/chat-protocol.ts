// Free chat's protocol (#352): every caller's one algebra over a conversation, in the shapes the server, the CLI, the SDK
// and the client all read. A command is a write (a turn sent under a parent, a sibling run again or over a revised
// line, the reply written by hand, the head moved, a branch dropped), decided on a revision and refused once the
// conversation has moved past it; the run it starts answers as a stream of events, a late reader attaches to a
// snapshot of the run in flight, and the conversation is read whole as its timeline. The shapes stay isomorphic to a
// story's where that is honest (log.ts: siblings under one parent are the versions of a turn, one head; `change` events;
// `run`/`attach`/`error` frames; `expectedRevision`), and they already carry what later milestones stand on: tool
// calls live and settled, approvals awaiting the player, the incident grant the host holds (read here, never written
// through any of these), so tools and approvals need no second protocol. Browser-safe.
import { ModelError, readFault, Usage } from "@effect-tavern/provider/src/fault.ts"
import { LibraryChanged } from "./outside.ts"
import { Cause, Schema } from "effect"
import {
  ChatIncidentGrant,
  ChatInput,
  ChatModelPair,
  ChatSettings,
  ChatStepInput,
  ChatStoredToolCallStatus,
  ChatToolCallFact,
  ChatTextPart,
  ChatTurn,
  EffortLevel,
  ProviderOptionsRecord,
} from "./chat.ts"
import { ProtocolConflict, ProtocolConflictItem } from "@effect-tavern/provider/src/protocol.ts"
import { NodeId, RunId, StoryId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { Revision } from "./revision.ts"

// ───────── Commands ─────────

/** The revision the caller decided on: a command naming one the conversation has moved past is refused before anything
 *  runs (revision.ts). Unsaid, the command runs on the conversation as it stands. */
const guard = { expectedRevision: Schema.optionalKey(Revision) }

/** The algebra over `node`: the session's own commands name the node each is about; a caller's may leave it to the head
 *  (`chatCommandAt`). */
const over = <N extends Schema.Top>(node: N) =>
  [
    /** A new turn under `parent` (the head when absent, a root when null): the line, sent and answered. */
    Schema.Struct({
      kind: Schema.Literal("send"),
      parent: Schema.optionalKey(Schema.NullOr(NodeId)),
      input: ChatInput,
      ...guard,
    }),
    /** The turn asked again: a sibling over the same line, run on the settings as they stand now (its own snapshot). A
     *  turn that failed with nothing written and nothing after it is asked again in place instead. */
    Schema.Struct({ kind: Schema.Literal("retry"), node, ...guard }),
    /** The line revised: a sibling over the new line, run. */
    Schema.Struct({ kind: Schema.Literal("edit"), node, input: ChatInput, ...guard }),
    /** The reply written by the player: a sibling over the same line, `supplied`, nothing asked of any model. */
    Schema.Struct({ kind: Schema.Literal("supply"), node, text: Schema.String, ...guard }),
    /** Head to a version's newest leaf, or an empty line (null): always named, null being a place of its own. */
    Schema.Struct({ kind: Schema.Literal("checkout"), node: Schema.NullOr(NodeId), ...guard }),
    /** The node and everything after it gone for good. */
    Schema.Struct({ kind: Schema.Literal("drop"), node, ...guard }),
    /** Deliver a steering message into the active run at the next tool/step boundary. */
    Schema.Struct({ kind: Schema.Literal("steer"), input: ChatInput, ...guard }),
    /** Queue a follow-up message to run once the active run finishes its current work. */
    Schema.Struct({ kind: Schema.Literal("followUp"), input: ChatInput, ...guard }),
  ] as const

export const ChatCommand = Schema.Union(over(NodeId))
export type ChatCommand = typeof ChatCommand.Type
/** A command as a caller sends it: a node it leaves out is the head when the command runs. */
export const ChatWireCommand = Schema.Union(over(Schema.optionalKey(NodeId)))
export type ChatWireCommand = typeof ChatWireCommand.Type
export const decodeChatCommand = Schema.decodeUnknownSync(ChatWireCommand)
/** The commands that start a run (a model is asked): the gate's to hold one at a time. The others write at once. */
export const runs = (c: Pick<ChatCommand, "kind">): boolean =>
  c.kind === "send" || c.kind === "retry" || c.kind === "edit"

/** What a caller sends to what the session runs: an unsaid node is the head; on an empty conversation, refused. */
export const chatCommandAt = (c: ChatWireCommand, head: NodeId | null): ChatCommand => {
  if (c.kind === "send" || c.kind === "checkout" || c.kind === "steer" || c.kind === "followUp" || c.node !== undefined)
    return c as ChatCommand
  if (head === null) throw new Rejected({ message: `${c.kind}: the conversation has no turn to name` })
  return { ...c, node: head }
}

/** A conversation Agent works in is two states: its log, and what its calls did to the tavern (a setting applied, a
 *  draft left), which is never taken back with the log. So its turns stay as the record of it: none is written over
 *  by hand, none dropped. A retry runs one again beside it. */
export const recordStands = (kind: "supply" | "drop", settings: Pick<ChatSettings, "mode">) => {
  if (settings.mode === "agent")
    throw new Rejected({ message: `${kind}: an Agent conversation keeps its turns; retry the turn instead` })
}

/** A stop as a caller sends it (`POST /chats/:id/stop`): naming a run stops that run or nothing. */
export const ChatStop = Schema.Struct({ runId: Schema.optionalKey(RunId) })
/** What a stop did: withdrew the run before its node was written, halted it after (what it wrote stays, `stopped`), or
 *  nothing ran (null). The shape of a story's (api.ts `StopResult`). */
export const ChatStopped = Schema.Struct({ stopped: Schema.NullOr(Schema.Literals(["withdrawn", "halted"])) })
export type ChatStopped = typeof ChatStopped.Type

// ───────── Settings ─────────

/** What a conversation that names nothing runs on now: the main model and its connection's own effort and output cap
 *  (none when no main model is set). What the Run settings panel shows as inherited. */
export const ChatInherited = Schema.Struct({
  model: Schema.NullOr(ChatModelPair),
  effort: Schema.optionalKey(EffortLevel),
  maxOutputTokens: Schema.optionalKey(Schema.Int),
})
export type ChatInherited = typeof ChatInherited.Type

// ───────── Opening ─────────

/** A conversation opened by its first line (`POST /chats`): one step, no empty conversation ever written. Its first
 *  frames are `run`, then `created` (the row is written with the first node, in the step the run begins), then the
 *  first turn's events. A `requestId` makes a retried open the same one. */
export const ChatOpen = Schema.Struct({
  input: ChatInput,
  settings: Schema.optionalKey(ChatSettings),
  requestId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
})
export type ChatOpen = typeof ChatOpen.Type

// ───────── The run, live ─────────

export const ChoiceOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  recommended: Schema.optionalKey(Schema.Boolean),
})
export type ChoiceOption = typeof ChoiceOption.Type
export const ChoiceItem = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.Array(ChoiceOption),
  multiSelect: Schema.optionalKey(Schema.Boolean),
  placeholder: Schema.optionalKey(Schema.String),
})
export type ChoiceItem = typeof ChoiceItem.Type
export const ApprovalQuestion = Schema.Struct({
  kind: Schema.Literal("approval"),
  toolCallId: Schema.String,
  op: Schema.String,
  title: Schema.String,
  because: Schema.Literals(["spendsModel", "mutatesAsset", "reachesOutside"]),
  input: Schema.Json,
})
export type ApprovalQuestion = typeof ApprovalQuestion.Type
export const ChoiceQuestion = Schema.Struct({
  kind: Schema.Literal("choice"),
  toolCallId: Schema.String,
  items: Schema.Array(ChoiceItem).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
})
export type ChoiceQuestion = typeof ChoiceQuestion.Type
export const ChatQuestion = Schema.Union([ApprovalQuestion, ChoiceQuestion])
export type ChatQuestion = typeof ChatQuestion.Type
export const ApprovalAnswer = Schema.Struct({
  kind: Schema.Literal("approval"),
  approve: Schema.Boolean,
  feedback: Schema.optionalKey(Schema.String),
  enableAutoApply: Schema.optionalKey(Schema.Boolean),
})
export type ApprovalAnswer = typeof ApprovalAnswer.Type
export const ChoiceAnswer = Schema.Struct({
  kind: Schema.Literal("choice"),
  dismissed: Schema.optionalKey(Schema.Boolean),
  answers: Schema.Record(
    Schema.String,
    Schema.Struct({ selected: Schema.Array(Schema.String), freeText: Schema.optionalKey(Schema.String) }),
  ),
})
export type ChoiceAnswer = typeof ChoiceAnswer.Type
export const ChatAnswer = Schema.Union([ApprovalAnswer, ChoiceAnswer])
export type ChatAnswer = typeof ChatAnswer.Type

/** Only the HTTP envelope names the open question. Its address never reaches the model. */
const address = { runId: RunId, ask: Schema.String }
export const ChatWireAnswer = Schema.Union([
  Schema.Struct({ ...address, ...ApprovalAnswer.fields }),
  Schema.Struct({ ...address, ...ChoiceAnswer.fields }),
])
export type ChatWireAnswer = typeof ChatWireAnswer.Type

export const ChatToolProgress = Schema.Struct({
  label: Schema.optionalKey(Schema.String),
  current: Schema.optionalKey(Schema.Finite),
  total: Schema.optionalKey(Schema.Finite),
  deltaText: Schema.optionalKey(Schema.String),
})
export type ChatToolProgress = typeof ChatToolProgress.Type

/** A tool call as a live reader sees it: its arguments still streaming (`input`, the input null), whole and waiting its
 *  turn (`called`), awaiting human approval/choice (`awaiting_input`), `running`, or settled (`ChatToolCallFact`). */
export const ChatLiveToolCall = Schema.Struct({
  ...ChatToolCallFact.fields,
  status: Schema.Union([ChatStoredToolCallStatus, Schema.Literals(["input", "running"])]),
  progress: Schema.optionalKey(ChatToolProgress),
})
export type ChatLiveToolCall = typeof ChatLiveToolCall.Type
/** A part of a step in flight, at the place the loop numbered it (provider tool-step.ts `part`): text and reasoning as
 *  they grow, a tool call as it goes. */
export const ChatLivePart = Schema.Union([
  ChatTextPart,
  Schema.Struct({ type: Schema.Literal("tool-call"), call: ChatLiveToolCall }),
])
export type ChatLivePart = typeof ChatLivePart.Type
export const ChatLiveStep = Schema.Struct({
  inputs: Schema.optionalKey(Schema.Array(ChatStepInput)),
  parts: Schema.Array(ChatLivePart),
})
export type ChatLiveStep = typeof ChatLiveStep.Type
/** The turn in flight: its node as written (pending, with its run snapshot) and its steps so far. A settled `ChatTurn`
 *  is one too. */
const ChatLiveTurn = ChatTurn.mapFields(({ steps: _steps, ...rest }) => ({
  ...rest,
  steps: Schema.Array(ChatLiveStep),
}))
export type ChatLiveTurn = typeof ChatLiveTurn.Type

/** A run's snapshot, folded from its events (chat-fold.ts): the turn in flight, none before its node is written. */
export const ChatRunView = Schema.Struct({ turn: Schema.NullOr(ChatLiveTurn) })
export type ChatRunView = typeof ChatRunView.Type

// ───────── Events ─────────

const at = { node: NodeId, step: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }
const part = { ...at, part: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }
/** What a command's stream says, as every reader decodes it. A `change` is the log's move (a node written or amended,
 *  nodes dropped, where head is, the revision it left); the rest are the run's, the provider tool loop's own events
 *  (tool-events.ts) under the node: a step opening, its text and reasoning growing at their part, a tool call opened and
 *  whole, run, and settled (its output already in the form it is kept and sent back in). */
export const ChatStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("change"),
    node: Schema.optionalKey(ChatTurn),
    dropped: Schema.optionalKey(Schema.Array(NodeId)),
    head: Schema.NullOr(NodeId),
    revision: Revision,
  }),
  Schema.Struct({ kind: Schema.Literal("step"), ...at }),
  Schema.Struct({
    kind: Schema.Literal("user-input"),
    ...at,
    mode: Schema.Literals(["steer", "followUp"]),
    input: ChatInput,
  }),
  Schema.Struct({
    kind: Schema.Literal("step-end"),
    ...at,
    ms: Schema.Finite,
    finishReason: Schema.String,
    usage: Usage,
  }),
  Schema.Struct({ kind: Schema.Literal("text"), ...part, text: Schema.String }),
  /** `providerOptions`: the part's whole metadata so far, whenever it changes. */
  Schema.Struct({
    kind: Schema.Literal("reasoning"),
    ...part,
    text: Schema.String,
    ms: Schema.optionalKey(Schema.Finite),
    providerOptions: Schema.optionalKey(ProviderOptionsRecord),
  }),
  Schema.Struct({ kind: Schema.Literal("tool-input"), ...part, toolCallId: Schema.String, name: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("tool-call"),
    ...part,
    toolCallId: Schema.String,
    name: Schema.String,
    input: Schema.Json,
  }),
  Schema.Struct({ kind: Schema.Literal("tool-start"), ...at, toolCallId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("tool-update"),
    ...at,
    toolCallId: Schema.String,
    label: Schema.optionalKey(Schema.String),
    current: Schema.optionalKey(Schema.Finite),
    total: Schema.optionalKey(Schema.Finite),
    deltaText: Schema.optionalKey(Schema.String),
    parentToolCallId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("tool-end"), ...at, call: ChatToolCallFact }),
])
export type ChatStreamEvent = typeof ChatStreamEvent.Type

/** A failure as a reader reads it: the message, the code a client words it by, and what the upstream said. */
export const ChatFailure = Schema.Struct({
  conflicts: Schema.optionalKey(Schema.Array(ProtocolConflictItem)),
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  requestId: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  conversation: Schema.optionalKey(StoryId),
  at: Schema.optionalKey(Schema.Number),
})
export type ChatFailure = typeof ChatFailure.Type

/** A run's failure as its readers read it: an upstream's as the upstream said it (no stack), a refusal by its code and
 *  words, anything else by its words alone. */
export const chatFailure = (cause: Cause.Cause<unknown>): ChatFailure => {
  const e: unknown = Cause.squash(cause)
  if (e instanceof ProtocolConflict) return { code: e.code, conflicts: e.conflicts, message: e.message }
  if (e instanceof ModelError) {
    const { code, message, status, requestId, body } = readFault(e)
    return {
      code,
      message,
      ...(status !== undefined && { status }),
      ...(requestId && { requestId }),
      ...(body && { body }),
    }
  }
  const code = e !== null && typeof e === "object" && "code" in e && typeof e.code === "string" ? e.code : undefined
  return { message: e instanceof Error ? e.message : String(e), ...(code && { code }) }
}

const ChatRowFrame = Schema.Struct({
  kind: Schema.Literal("chat"),
  id: StoryId,
  card: Schema.Null,
  title: Schema.NullOr(Schema.String),
  starred: Schema.Boolean,
  settings: ChatSettings,
  updated: Schema.Number,
  turns: Schema.Number,
  last: Schema.NullOr(ChatInput),
  first: Schema.NullOr(ChatInput),
  incident: Schema.NullOr(Schema.Struct({ conversation: StoryId, node: NodeId })),
  busy: Schema.Boolean,
})

/** Every frame a reader of a conversation's stream decodes: the events, and the frames of the gate and the host around
 *  them (run-gate.ts `GateOut`): `created` opens a conversation, `run` names the run started, `attach` is a late
 *  reader's snapshot with the questions open, `ask` and `answered` open and close a question, `error` is the failure
 *  that ended a run, `synced` carries the settled row and revision on clean completion. */
export const ChatFrame = Schema.Union([
  ...ChatStreamEvent.members,
  LibraryChanged,
  Schema.Struct({ kind: Schema.Literal("created"), conversation: StoryId }),
  Schema.Struct({ kind: Schema.Literal("run"), runId: RunId }),
  Schema.Struct({
    kind: Schema.Literal("attach"),
    runId: Schema.NullOr(RunId),
    ...ChatRunView.fields,
    asks: Schema.Array(Schema.Struct({ ask: Schema.String, question: ChatQuestion })),
  }),
  Schema.Struct({ kind: Schema.Literal("ask"), runId: RunId, ask: Schema.String, question: ChatQuestion }),
  Schema.Struct({ kind: Schema.Literal("answered"), runId: RunId, ask: Schema.String, answered: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("error"), ...ChatFailure.fields }),
  Schema.Struct({
    kind: Schema.Literal("synced"),
    chat: ChatRowFrame,
    revision: Revision,
    inherited: Schema.optionalKey(ChatInherited),
  }),
])
export type ChatFrame = typeof ChatFrame.Type
export const decodeChatFrame = Schema.decodeUnknownSync(ChatFrame)

// ───────── The conversation, read whole ─────────

/** A conversation as a reader draws it (`GET /chats/:id`): every node (each with the run snapshot it ran with and its
 *  steps; siblings under one parent are its versions, log.ts `children`), the head, the revision, the Run settings and
 *  what they inherit, and the incident grant the host bound it to, read only. */
export const ChatTimeline = Schema.Struct({
  nodes: Schema.Array(ChatTurn),
  head: Schema.NullOr(NodeId),
  next: NodeId,
  revision: Revision,
  settings: ChatSettings,
  inherited: ChatInherited,
  grant: Schema.optionalKey(ChatIncidentGrant),
  /** Planned questions kept in a checkpoint, available to a new reader after the original run has ended. */
  resumable: Schema.optionalKey(
    Schema.Array(Schema.Struct({ node: NodeId, runId: RunId, ask: Schema.String, question: ChatQuestion })),
  ),
})
export type ChatTimeline = typeof ChatTimeline.Type
