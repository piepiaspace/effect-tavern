// Agent chat tools adapt the chat catalog to checkpointed execution. Human questions (`ask_user`) return a planned
// suspension so AgentCore can persist the pending turn before the host publishes it; catalog operations and granted
// external MCP tools execute directly.
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { jsonTool, loopTool } from "@effect-tavern/provider/src/tools.ts"
import { Cause, Clock, Context, Effect, Exit, Schema } from "effect"
import { DEFAULT_TOOL_EXEC_MS } from "./agent-core/budget.ts"
import type { AgentTool } from "./agent-core/types.ts"
import type { ForeignTool } from "./external-mcp.ts"
import { foreignLoopTool } from "./external-tools.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { ChatBodies } from "./attachment-cas.ts"
import { AuditRef } from "./catalog/authorize.ts"
import { ChangesRef, execute, type ChangeSink, type GuardedOp } from "./catalog/execute.ts"
import { toolInputSchema } from "./catalog/surfaces.ts"
import { wireToolName } from "./catalog/op.ts"
import { canonicalJson, hashUtf8 } from "./storage.ts"
import { chatAuthor, type ChatCatalog } from "./chat-tools.ts"
import { ASK_USER, AskInput, acceptsAnswer, toldAnswer } from "./chat-ask.ts"
import {
  ChatAnswer,
  ChatQuestion,
  type ChatAnswer as ChatAnswerType,
  type ChatQuestion as ChatQuestionType,
} from "./chat-protocol.ts"
import { ObjectId } from "./ids.ts"
import { untrustedForModel } from "./catalog/untrusted.ts"

const failed = (code: string, message: string): ToolResult => ({ ok: false, code, message })
const result = (value: unknown): ToolResult => ({ ok: true, value: value as Schema.Json })
const CHAT_AGENT_TOOL_ADAPTER_VERSION = 2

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
          title: item.tool.title,
          description: item.tool.description,
          input: item.tool.inputSchema,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }),
  )

const catalogAgentTool = (
  op: GuardedOp<unknown>,
  spec: ChatAgentToolsSpec,
  services: Context.Context<unknown>,
): AgentTool =>
  jsonTool({
    description: op.description,
    execMs: DEFAULT_TOOL_EXEC_MS,
    inputSchema: toolInputSchema(op),
    execute: (input, context) =>
      execute(op, input, {
        authority: { kind: "owner" },
        surface: "chat",
        callId: context.toolCallId,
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
      ),
  })

const askUserAgentTool = (): AgentTool => ({
  description:
    "Ask the player 1–4 questions when their preferences would change your next step. Keep each question to one short sentence and put what it needs explained in the option descriptions. Give distinct item and option ids. Mark recommended options and allow multiple selections with multiSelect when appropriate. The player can always write a free-text answer, alone or beside a pick, or skip any question: skipped lists the ids left unanswered.",
  inputSchema: loopTool(AskInput, "Ask the player a question.", () =>
    Effect.succeed(failed("unavailable", "AgentCore owns execution.")),
  ).inputSchema,
  execute: () => Effect.succeed(failed("unavailable", "Questions must be resumed by AgentCore.")),
  executeAgent: (input, context) => {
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
    if (!resolution.answered)
      return Effect.succeed({
        kind: "result",
        result: failed(resolution.code ?? "unavailable", resolution.message ?? "Nobody is available to answer."),
      })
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
  readonly grant: import("./chat.ts").ChatIncidentGrant | undefined
  readonly bodies: ChatBodies
}

const auditedForeignTool = (foreign: ForeignTool, lease: string, services: Context.Context<unknown>): AgentTool => {
  const base = foreignLoopTool(foreign, lease)
  return {
    ...base,
    execute: (input, context) =>
      Effect.gen(function* () {
        const audit = yield* AuditRef
        const at = yield* Clock.currentTimeMillis
        const run = base.execute(input, context)
        const eff: Effect.Effect<ToolResult, unknown> = Effect.isEffect(run) ? run : Effect.promise(() => run)
        return yield* eff.pipe(
          Effect.onExit((exit) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) => {
              const out = Exit.isSuccess(exit) ? exit.value : undefined
              const status = out
                ? out.ok
                  ? "completed"
                  : "failed"
                : Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                  ? "aborted"
                  : "failed"
              return audit.record({
                op: `catalog.external.${foreign.wire}`,
                surface: "chat",
                verdict: "allow",
                status,
                ...(out && !out.ok && { code: out.code }),
                callId: context.toolCallId,
                at,
                ms: now - at,
              })
            }),
          ),
        )
      }).pipe(Effect.provideContext(services)),
  }
}

/** Tools for AgentCore. `ask_user` returns a planned suspension that the runner checkpoints before publish.
 *  `read_output` is injected uniformly by AgentCore's frozen snapshot whenever a `BlobCasPort` is provided. */
export const chatAgentTools = (spec: ChatAgentToolsSpec): Effect.Effect<Readonly<Record<string, AgentTool>>> => {
  const services = spec.catalog?.services ?? (Context.empty() as Context.Context<unknown>)
  const catalog = Object.fromEntries(
    spec.ops.map((op) => [wireToolName(op.name), catalogAgentTool(op, spec, services)]),
  )
  const external = Object.fromEntries(
    spec.foreign.map((foreign) => [foreign.wire, auditedForeignTool(foreign, spec.lease, services)]),
  )
  return Effect.succeed({
    ...catalog,
    ...external,
    ...(spec.ask === false ? {} : { [ASK_USER]: askUserAgentTool() }),
  })
}
