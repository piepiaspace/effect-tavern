// Free chat's protocol (#352): every caller's one algebra over a conversation, in the shapes the server, the CLI, the SDK
// and the client all read. A command is a write (a turn sent under a parent, a sibling run again or over a revised
// line, the reply written by hand, the head moved, a branch dropped), decided on a revision and refused once the
// conversation has moved past it; the run it starts answers as a stream of events, a late reader attaches to a
// snapshot of the run in flight, and the conversation is read whole as its timeline. The shapes stay isomorphic to a
// story's where that is honest (log.ts: siblings under one parent are the versions of a turn, one head; `change` events;
// `run`/`attach`/`error` frames; `expectedRevision`), and they already carry what later milestones stand on: tool
// calls live and settled, approvals awaiting the player, the incident grant the host holds (read here, never written
// through any of these), so tools and approvals need no second protocol. Browser-safe.
import { ModelError, readFault } from "@effect-tavern/provider/src/fault.ts"
import { Cause, Schema } from "effect"
import { WindowSetting } from "./budget.ts"
import {
  ChatIncidentGrant,
  ChatInput,
  ChatModelPair,
  ChatScopePreset,
  ChatSettings,
  ChatToolCallFact,
  ChatToolCallStatus,
  ChatTurn,
  EffortLevel,
  ProviderOptionsRecord,
  SamplingKnobs,
  ToolOutputPayload,
  type ChatSampling,
} from "./chat.ts"
import { HatId, NodeId, RunId, StoryId } from "./ids.ts"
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
  if (c.kind === "send" || c.kind === "checkout" || c.node !== undefined) return c as ChatCommand
  if (head === null) throw new Rejected({ message: `${c.kind}: the conversation has no turn to name` })
  return { ...c, node: head }
}

/** A stop as a caller sends it (`POST /chats/:id/stop`): naming a run stops that run or nothing. */
export const ChatStop = Schema.Struct({ runId: Schema.optionalKey(RunId) })
/** What a stop did: withdrew the run before its node was written, halted it after (what it wrote stays, `stopped`), or
 *  nothing ran (null). The shape of a story's (api.ts `StopResult`). */
export const ChatStopped = Schema.Struct({ stopped: Schema.NullOr(Schema.Literals(["withdrawn", "halted"])) })
export type ChatStopped = typeof ChatStopped.Type

// ───────── Settings ─────────

/** An edit of the Run settings: each key set, or cleared with null (back to inheriting, a knob back to unsent). Sampling
 *  is edited knob by knob. The incident grant is not here: the host holds it, no patch reaches it. */
export const ChatSettingsPatch = Schema.Struct({
  model: Schema.optionalKey(Schema.NullOr(ChatModelPair)),
  systemPrompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  effort: Schema.optionalKey(Schema.NullOr(EffortLevel)),
  sampling: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        temperature: Schema.optionalKey(Schema.NullOr(SamplingKnobs.temperature)),
        topP: Schema.optionalKey(Schema.NullOr(SamplingKnobs.topP)),
        maxOutputTokens: Schema.optionalKey(Schema.NullOr(SamplingKnobs.maxOutputTokens)),
        stopSequences: Schema.optionalKey(Schema.NullOr(SamplingKnobs.stopSequences)),
      }),
    ),
  ),
  hat: Schema.optionalKey(Schema.NullOr(HatId)),
  window: Schema.optionalKey(Schema.NullOr(WindowSetting)),
  enabledToolGroups: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  externalMcpIds: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  scope: Schema.optionalKey(Schema.NullOr(ChatScopePreset)),
  ...guard,
})
export type ChatSettingsPatch = typeof ChatSettingsPatch.Type
export const decodeChatSettingsPatch = Schema.decodeUnknownSync(ChatSettingsPatch)

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
/** Settings in their one stored shape: nothing that means "inherit" or "unsent" is kept (a null pair or hat, a blank
 *  system prompt, an empty sampling or tool list, no ceiling), so `{}` is the naked default and equal settings are
 *  equal JSON. */
export const normalizeChatSettings = (s: ChatSettings): ChatSettings => {
  const out: Mutable<ChatSettings> = {}
  if (s.model) out.model = s.model
  if (s.systemPrompt?.trim()) out.systemPrompt = s.systemPrompt
  if (s.effort !== undefined) out.effort = s.effort
  const sampling = Object.fromEntries(
    Object.entries(s.sampling ?? {}).filter(([, v]) => v !== undefined),
  ) as ChatSampling
  if (sampling.stopSequences && !sampling.stopSequences.length) delete (sampling as Mutable<ChatSampling>).stopSequences
  if (Object.keys(sampling).length) out.sampling = sampling
  if (s.hat) out.hat = s.hat
  if (s.window && s.window.ceiling !== null) out.window = s.window
  if (s.enabledToolGroups?.length) out.enabledToolGroups = s.enabledToolGroups
  if (s.externalMcpIds?.length) out.externalMcpIds = s.externalMcpIds
  if (s.scope !== undefined) out.scope = s.scope
  return out
}

/** The settings after a patch, normalized. */
export const applyChatSettingsPatch = (
  s: ChatSettings,
  { expectedRevision: _revision, ...patch }: ChatSettingsPatch,
): ChatSettings => {
  const next: Record<string, unknown> = { ...s }
  for (const [key, value] of Object.entries(patch)) {
    if (key === "sampling" && value !== null && value !== undefined)
      next.sampling = Object.fromEntries(
        Object.entries({ ...s.sampling, ...(value as object) }).filter(([, v]) => v !== null && v !== undefined),
      )
    else if (value === null) delete next[key]
    else if (value !== undefined) next[key] = value
  }
  return normalizeChatSettings(next)
}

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
 *  frames are `created` then `run`, then the first turn's events. A `requestId` makes a retried open the same one. */
export const ChatOpen = Schema.Struct({
  input: ChatInput,
  settings: Schema.optionalKey(ChatSettings),
  requestId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
})
export type ChatOpen = typeof ChatOpen.Type

// ───────── The run, live ─────────

/** A streamed piece of a step's text or reasoning, as the model writes it; a reasoning part's provider metadata (a
 *  signature, an encrypted block) rides it and the last one written stands (ai-sdk's own rule). */
export const ChatStreamPart = Schema.Union([
  Schema.Struct({ type: Schema.Literals(["text-start", "text-end"]), id: Schema.String }),
  Schema.Struct({ type: Schema.Literal("text-delta"), id: Schema.String, text: Schema.String }),
  Schema.Struct({
    type: Schema.Literals(["reasoning-start", "reasoning-end"]),
    id: Schema.String,
    providerMetadata: Schema.optionalKey(ProviderOptionsRecord),
  }),
  Schema.Struct({
    type: Schema.Literal("reasoning-delta"),
    id: Schema.String,
    text: Schema.String,
    providerMetadata: Schema.optionalKey(ProviderOptionsRecord),
  }),
])
export type ChatStreamPart = typeof ChatStreamPart.Type

/** What a run asks the player (M2: a tool call's approval), through its run signal's `ask`: the gate (run-gate.ts) keeps
 *  it open under an id of its own, carries it on every attach, and closes it with the answer, or with none (denied)
 *  once the run stops or ends or nobody who answers is left. What the card in the conversation shows; its call, by
 *  `toolCallId`, is the one running in the turn. */
export const ChatQuestion = Schema.Struct({
  toolCallId: Schema.String,
  toolName: Schema.String,
  summary: Schema.String,
  inputPreview: Schema.Json,
})
export type ChatQuestion = typeof ChatQuestion.Type
/** The player's answer to a question open on a run (`POST /chats/:id/answer`): naming the run and the question, it
 *  reaches that question or nothing. */
export const ChatAnswer = Schema.Struct({ runId: RunId, ask: Schema.String, approve: Schema.Boolean })
export type ChatAnswer = typeof ChatAnswer.Type

/** A tool call as a live reader sees it: running (awaiting an answer while a question names it), or settled (then a
 *  `ChatToolCallFact`). */
export const ChatLiveToolCall = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.String,
  input: Schema.Json,
  status: Schema.Union([ChatToolCallStatus, Schema.Literal("running")]),
  output: Schema.optionalKey(ToolOutputPayload),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.String, message: Schema.String })),
  receiptId: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Finite),
})
export type ChatLiveToolCall = typeof ChatLiveToolCall.Type
/** A part of a step in flight: a settled part, or text and reasoning still streaming under their stream id. */
export const ChatLivePart = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String, id: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("reasoning"),
    text: Schema.String,
    providerOptions: Schema.optionalKey(ProviderOptionsRecord),
    id: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("tool-call"), call: ChatLiveToolCall }),
])
export type ChatLivePart = typeof ChatLivePart.Type
export const ChatLiveStep = Schema.Struct({ parts: Schema.Array(ChatLivePart) })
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
/** What a command's stream says, as every reader decodes it. A `change` is the log's move (a node written or amended,
 *  nodes dropped, where head is, the revision it left); the rest are the run's: a step opening, a streamed piece, a tool
 *  call starting and settling (its output already in the form it is kept and sent back in). `settings` is a settings
 *  write. */
export const ChatStreamEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("change"),
    node: Schema.optionalKey(ChatTurn),
    dropped: Schema.optionalKey(Schema.Array(NodeId)),
    head: Schema.NullOr(NodeId),
    revision: Revision,
  }),
  Schema.Struct({ kind: Schema.Literal("step"), ...at }),
  Schema.Struct({ kind: Schema.Literal("part"), ...at, part: ChatStreamPart }),
  Schema.Struct({
    kind: Schema.Literal("tool-start"),
    ...at,
    toolCallId: Schema.String,
    name: Schema.String,
    input: Schema.Json,
  }),
  Schema.Struct({ kind: Schema.Literal("tool-end"), ...at, call: ChatToolCallFact }),
  Schema.Struct({ kind: Schema.Literal("settings"), settings: ChatSettings, revision: Revision }),
])
export type ChatStreamEvent = typeof ChatStreamEvent.Type

/** A failure as a reader reads it: the message, the code a client words it by, and what the upstream said. */
export const ChatFailure = Schema.Struct({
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

/** Every frame a reader of a conversation's stream decodes: the events, and the frames of the gate and the host around
 *  them (run-gate.ts `GateOut`): `created` opens a conversation, `run` names the run started, `attach` is a late
 *  reader's snapshot with the questions open, `ask` and `answered` open and close a question, `error` is the failure
 *  that ended a run. */
export const ChatFrame = Schema.Union([
  ...ChatStreamEvent.members,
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
})
export type ChatTimeline = typeof ChatTimeline.Type
