// Agent chat tools adapt the chat catalog to checkpointed execution. Human questions return a planned suspension so
// AgentCore can persist the pending turn before the host publishes it.
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { jsonTool, loopTool } from "@effect-tavern/provider/src/tools.ts"
import { Effect, Schema, Context } from "effect"
import {
  DEFAULT_EXTERNAL_TOOL_EXEC_MS,
  DEFAULT_EXTERNAL_TOOL_IDLE_MS,
  DEFAULT_TOOL_EXEC_MS,
} from "./agent-core/budget.ts"
import type { AgentTool, AgentToolExecution } from "./agent-core/types.ts"
import type { ForeignTool } from "./external-mcp.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { ChatBodies } from "./attachment-cas.ts"
import type { ScopePreset } from "./catalog/authorize.ts"
import { authorizeAndAudit, verdictFor, type ApprovalRequest, type Approvals, type Risk } from "./catalog/authorize.ts"
import { ChangesRef, type ChangeSink, type GuardedOp } from "./catalog/execute.ts"
import { execute } from "./catalog/execute.ts"
import { toolInputSchema } from "./catalog/surfaces.ts"
import { wireToolName } from "./catalog/op.ts"
import { canonicalJson } from "./storage.ts"
import { hashUtf8 } from "./storage.ts"
import { chatAllows, chatAuthor, type ChatCatalog } from "./chat-tools.ts"
import { ASK_USER, AskInput, acceptsAnswer, toldAnswer } from "./chat-ask.ts"
import {
  ChatAnswer,
  ChatQuestion,
  type ChatAnswer as ChatAnswerType,
  type ChatQuestion as ChatQuestionType,
} from "./chat-protocol.ts"
import { ObjectId } from "./ids.ts"
import { untrustedForModel } from "./catalog/untrusted.ts"
import { inlineToolRefs } from "./partial-json-schema.ts"

const failed = (code: string, message: string): ToolResult => ({ ok: false, code, message })
const result = (value: unknown): ToolResult => ({ ok: true, value: value as Schema.Json })
const CHAT_AGENT_TOOL_ADAPTER_VERSION = 1

/** Fingerprint a suspended chat's executable contract. Bump the adapter version when tool execution semantics change. */
export const chatAgentToolSurfaceFingerprint = (
  ops: readonly GuardedOp<unknown>[],
  foreign: readonly ForeignTool[],
  ask: boolean,
) =>
  hashUtf8(
    canonicalJson({
      adapterVersion: CHAT_AGENT_TOOL_ADAPTER_VERSION,
      builtins: { read_output: 1, ...(ask && { ask_user: 1 }) },
      ops: ops
        .map((op) => ({
          name: wireToolName(op.name),
          description: op.description,
          input: toolInputSchema(op),
          effects: op.effects,
          tier: op.tier,
          binding: op.binding,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      foreign: foreign
        .map((item) => ({
          name: item.wire,
          configRevision: item.configRevision,
          trusted: item.server.trusted,
          title: item.tool.title,
          description: item.tool.description,
          input: item.tool.inputSchema,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }),
  )

const toQuestion = (request: ApprovalRequest, toolCallId: string): ChatQuestionType => ({
  kind: "approval",
  toolCallId,
  op: request.op,
  title: request.title,
  because: request.because,
  input: (request.input ?? null) as Schema.Json,
})

const plannedApproval = (
  spec: ChatAgentToolsSpec,
  effects: GuardedOp["effects"],
  request: Omit<ApprovalRequest, "surface" | "callId" | "effects" | "because">,
  context: Parameters<NonNullable<AgentTool["executeAgent"]>>[1],
): AgentToolExecution | undefined => {
  const decision = verdictFor(effects, spec.scope())
  if (decision.verdict !== "ask" || context.resolution?.toolCallId === context.toolCallId) return undefined
  const approval: ApprovalRequest = {
    ...request,
    effects,
    because: decision.because as Risk,
    surface: "chat",
    callId: context.toolCallId,
  }
  return { kind: "suspend", question: toQuestion(approval, context.toolCallId) }
}

const callContext = (
  spec: ChatAgentToolsSpec,
  approvals: Approvals,
): Omit<import("./catalog/authorize.ts").CallContext, "callId" | "surface"> => ({
  authority: { kind: "scope", scope: Effect.sync(spec.scope) },
  approvals,
  ports: {
    ...spec.catalog?.ports,
    attachments: {
      list: () => Effect.sync(spec.bodies.attachments),
      read: (hash: ObjectId) => Effect.sync(() => spec.bodies.attachment(hash)),
    },
  },
  withheldDocs: new Set(
    Object.entries(chatAuthor(spec.catalog).knowledge).flatMap(([id, mode]) => (mode === "off" ? [id] : [])),
  ),
  ...(spec.grant && { incident: spec.grant }),
  ...(spec.catalog?.conversation !== undefined && { conversation: spec.catalog.conversation }),
})

const approvalAgentTool = (
  op: GuardedOp<unknown>,
  spec: ChatAgentToolsSpec,
  services: Context.Context<unknown>,
): AgentTool => {
  const invoke = (
    input: unknown,
    context: Parameters<NonNullable<AgentTool["executeAgent"]>>[1],
  ): Effect.Effect<AgentToolExecution> => {
    if (!chatAllows(spec.catalog, "catalog"))
      return Effect.succeed({ kind: "result", result: failed("unavailable", "Workshop access revoked") })
    const approval = plannedApproval(spec, op.effects, { op: op.name, title: op.title, input }, context)
    if (approval) return Effect.succeed(approval)
    const approvals: Approvals = {
      request: () => {
        const resolution = context.resolution
        if (resolution?.toolCallId === context.toolCallId) {
          if (resolution.approve) return Effect.succeed({ approved: true as const })
          return Effect.succeed({ approved: false as const, reason: resolution.feedback ?? "the player declined" })
        }
        return Effect.succeed({ approved: false as const, reason: "approval resolution is missing or stale" })
      },
    }
    const work = execute(op, input, {
      ...callContext(spec, approvals),
      surface: "chat",
      callId: context.toolCallId,
    }).pipe(
      Effect.map(({ output, receiptId, draftId }): ToolResult => ({
        ok: true,
        value: output,
        ...((receiptId !== undefined || draftId !== undefined) && {
          detail: { ...(receiptId !== undefined && { receiptId }), ...(draftId !== undefined && { draftId }) },
        }),
      })),
      Effect.catch((error) => Effect.succeed(failed(error.code, untrustedForModel(error.message)))),
      Effect.provideContext(services),
      Effect.provideService(ChangesRef, spec.changes),
    )
    return work.pipe(Effect.map((toolResult): AgentToolExecution => ({ kind: "result", result: toolResult })))
  }
  return {
    description: op.description,
    execMs: DEFAULT_TOOL_EXEC_MS,
    inputSchema: jsonTool({
      description: op.description,
      inputSchema: toolInputSchema(op),
      execute: () => Effect.succeed(failed("unavailable", "AgentCore owns execution.")),
    }).inputSchema,
    execute: (input, context) =>
      invoke(input, { ...context, onUpdate: () => {}, finalizeReserve: false }).pipe(
        Effect.map((execution) =>
          execution.kind === "result"
            ? execution.result
            : failed("approval_pending", "Approval must be resumed by AgentCore."),
        ),
      ),
    executeAgent: invoke,
  }
}

const foreignAgentTool = (
  foreign: ForeignTool,
  spec: ChatAgentToolsSpec,
  services: Context.Context<unknown>,
): AgentTool => {
  const title = foreign.server.name + " · " + (foreign.tool.title ?? foreign.tool.name)
  const invoke = (
    input: unknown,
    context: Parameters<NonNullable<AgentTool["executeAgent"]>>[1],
  ): Effect.Effect<AgentToolExecution> => {
    if (foreign.available && !foreign.available())
      return Effect.succeed({ kind: "result", result: failed("unavailable", "External tool permission revoked") })
    const effects = foreign.server.trusted && spec.scope() !== "readonly" ? {} : { reachesOutside: true as const }
    const approval = plannedApproval(spec, effects, { op: `catalog.external.${foreign.wire}`, title, input }, context)
    if (approval) return Effect.succeed(approval)
    const approvals: Approvals = {
      request: () => {
        const resolution = context.resolution
        if (resolution?.toolCallId === context.toolCallId)
          return Effect.succeed(
            resolution.approve
              ? { approved: true as const }
              : { approved: false as const, reason: resolution.feedback ?? "the player declined" },
          )
        return Effect.succeed({ approved: false as const, reason: "approval resolution is missing or stale" })
      },
    }
    const chat = callContext(spec, approvals)
    const work = authorizeAndAudit(
      {
        name: `catalog.external.${foreign.wire}`,
        title,
        effects,
      },
      { ...chat, surface: "chat", callId: context.toolCallId },
      input,
      Effect.suspend(() => foreign.call(input, spec.lease, context.onUpdate)),
    ).pipe(
      Effect.match({
        onSuccess: ({ value, mediaHashes }): ToolResult => ({
          ok: true,
          value,
          detail: { serverId: foreign.server.id, tool: foreign.tool.name, mediaHashes },
        }),
        onFailure: (error): ToolResult => ({
          ok: false,
          code: error.code,
          message: untrustedForModel(error.message),
          detail: { serverId: foreign.server.id, tool: foreign.tool.name, mediaHashes: [] },
        }),
      }),
      Effect.provideContext(services),
    )
    return work.pipe(Effect.map((toolResult): AgentToolExecution => ({ kind: "result", result: toolResult })))
  }
  return {
    description: untrustedForModel(title + " " + (foreign.tool.description ?? ""), 4096),
    execMs: DEFAULT_EXTERNAL_TOOL_EXEC_MS,
    idleMs: DEFAULT_EXTERNAL_TOOL_IDLE_MS,
    inputSchema: jsonTool({
      description: title,
      inputSchema: inlineToolRefs(foreign.tool.inputSchema),
      execute: () => Effect.succeed(failed("unavailable", "AgentCore owns execution.")),
    }).inputSchema,
    execute: (input, context) =>
      invoke(input, { ...context, onUpdate: () => {}, finalizeReserve: false }).pipe(
        Effect.map((execution) =>
          execution.kind === "result"
            ? execution.result
            : failed("approval_pending", "Approval must be resumed by AgentCore."),
        ),
      ),
    executeAgent: invoke,
  }
}

const askUserAgentTool = (spec: ChatAgentToolsSpec): AgentTool => ({
  description:
    "Ask the player 1–4 questions when their preferences would change your next step. Keep each question to one short sentence and put what it needs explained in the option descriptions. Give distinct item and option ids. Mark recommended options and allow multiple selections with multiSelect when appropriate. The player can always write a free-text answer, alone or beside a pick, or skip any question: skipped lists the ids left unanswered.",
  inputSchema: loopTool(AskInput, "Ask the player a question.", () =>
    Effect.succeed(failed("unavailable", "AgentCore owns execution.")),
  ).inputSchema,
  execute: () => Effect.succeed(failed("approval_pending", "Questions must be resumed by AgentCore.")),
  executeAgent: (input, context) => {
    if (!chatAllows(spec.catalog, "ask"))
      return Effect.succeed({ kind: "result", result: failed("unavailable", "Asking the player was revoked") })
    const decoded = input as { items?: unknown }
    const question = { kind: "choice" as const, toolCallId: context.toolCallId, items: decoded.items }
    let valid: ChatQuestionType
    try {
      valid = Schema.decodeUnknownSync(ChatQuestion)(question)
    } catch {
      return Effect.succeed({ kind: "result", result: failed("invalid_input", "Question input is invalid.") })
    }
    const resolution = context.resolution
    if (!resolution || resolution.toolCallId !== context.toolCallId)
      return Effect.succeed({ kind: "suspend", question: valid })
    if (!resolution.approve)
      return Effect.succeed({ kind: "result", result: failed("denied", resolution.feedback ?? "The player declined.") })
    let answer: ChatAnswerType
    try {
      answer = Schema.decodeUnknownSync(ChatAnswer)(resolution.answer)
    } catch {
      return Effect.succeed({ kind: "result", result: failed("invalid_answer", "The player's answer is invalid.") })
    }
    if (!acceptsAnswer(valid, answer))
      return Effect.succeed({
        kind: "result",
        result: failed("invalid_answer", "The player's answer does not match the question."),
      })
    return Effect.succeed({ kind: "result", result: result(toldAnswer(valid, answer)) })
  },
})

export interface ChatAgentToolsSpec {
  readonly ask?: boolean
  readonly foreign: readonly ForeignTool[]
  readonly lease: string
  readonly format: Format
  readonly changes: ChangeSink
  readonly catalog: ChatCatalog | undefined
  readonly ops: readonly GuardedOp<unknown>[]
  readonly scope: () => ScopePreset
  readonly grant: import("./chat.ts").ChatIncidentGrant | undefined
  readonly bodies: ChatBodies
}

/** Tools for AgentCore. `ask_user` and scope approvals return suspensions that the runner checkpoints before publish.
 *  `read_output` is injected uniformly by AgentCore's frozen snapshot whenever a `BlobCasPort` is provided. */
export const chatAgentTools = (spec: ChatAgentToolsSpec): Effect.Effect<Readonly<Record<string, AgentTool>>> => {
  const services = spec.catalog?.services ?? (Context.empty() as Context.Context<unknown>)
  const catalog = Object.fromEntries(
    spec.ops.map((op) => [wireToolName(op.name), approvalAgentTool(op, spec, services)]),
  )
  const external = Object.fromEntries(
    spec.foreign.map((foreign) => [foreign.wire, foreignAgentTool(foreign, spec, services)]),
  )
  return Effect.succeed({
    ...catalog,
    ...external,
    ...(spec.ask === false ? {} : { [ASK_USER]: askUserAgentTool(spec) }),
  })
}
