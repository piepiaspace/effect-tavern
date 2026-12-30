// Agent's tool catalog surface (#352/#379): selects the catalog operations exposed to a free chat, lists their wire
// names (plus mounted external MCP tools, `read_output`, and `ask_user`), and projects settled AgentCore tool traces
// into persisted `ChatToolCallFact` records using the single unified `ToolResultPolicy` output detail.
import { resolveAgents, type ResolvedAgent } from "./agents/resolve.ts"
import type { ForeignTool } from "./external-mcp.ts"
import type { ToolTrace } from "@effect-tavern/provider/src/tool-events.ts"
import type { Context, Schema } from "effect"
import type { ChatIncidentGrant, ChatSettings, ChatToolCallFact, ToolOutputPayload } from "./chat.ts"
import { READ_OUTPUT } from "./chat-fold.ts"
import { ASK_USER } from "./chat-ask.ts"
import type { ChatQuestion, ChatAnswer } from "./chat-protocol.ts"
import type { GuardedOp } from "./catalog/execute.ts"
import { catalogDoors } from "./catalog/codemode.ts"
import { wireToolName, type AnyOp, type Binding, type OpPorts } from "./catalog/op.ts"
import { opsFor } from "./catalog/surfaces.ts"
import type { StoryId } from "./ids.ts"
import type { RunSignal } from "./run-signal.ts"
import type { ExternalTools } from "./external-mcp.ts"
import type { MediaAsset } from "./generated-media.ts"

/** A run can ask the player questions (`ask_user`). An unattended run gets no answer. */
export type ChatSignal = Pick<
  RunSignal<ChatQuestion, ChatAnswer>,
  "waitMs" | "interactive" | "stopped" | "onStop" | "ask"
>

/** The catalog as the host lends it to its conversations: the operations (registry.ts `catalog`), the ports onto its
 *  stores, and the services the operations run against (the models, the sandbox, the audit). */
export interface ChatCatalog {
  readonly author?: () => ResolvedAgent
  readonly external?: ExternalTools
  readonly ops: readonly AnyOp[]
  readonly ports: OpPorts
  readonly services?: Context.Context<unknown>
  /** The conversation these tools are lent to, by the host: a receipt or a draft a call leaves names it. */
  readonly conversation?: StoryId | undefined
}

/** Author as it stands now. A host that lends none runs the built-in role as it ships. */
export const chatAuthor = (catalog: ChatCatalog | undefined): ResolvedAgent =>
  catalog?.author?.() ?? resolveAgents({})["builtin:author"]

/** Minimal diagnostic probes that may issue a model request yet stay available directly to Tavern Author in chat. */
const CHAT_ALLOWED_SPENDS_MODEL = new Set(["config.testProvider"])

/** A single catalog for Agent and its sandbox. Playground has neither, even on a bound incident. */
export const chatOps = (
  catalog: ChatCatalog | undefined,
  settings: ChatSettings,
  grant: ChatIncidentGrant | undefined,
): GuardedOp<unknown>[] => {
  if (!catalog || settings.mode !== "agent") return []
  const within: Binding[] = ["conversation", ...(grant ? ["incident" as const] : [])]
  const ops = opsFor(catalog.ops, { surface: "codemode", within }).filter(
    (op) => !op.effects.spendsModel || CHAT_ALLOWED_SPENDS_MODEL.has(op.name),
  )
  return [...opsFor(ops, { surface: "chat", within }), ...catalogDoors(ops, "chat")]
}

/** The tool names a run offers for `ops`, as the snapshot and the protocol check read them: the operations' wire names,
 *  the external tools mounted beside them, the paging tool and the player question tool. */
export const chatToolNames = (
  ops: readonly GuardedOp<unknown>[],
  foreign: readonly ForeignTool[] = [],
  ask = true,
): string[] =>
  ops.length || foreign.length
    ? [
        ...ops.map((op) => wireToolName(op.name)),
        ...foreign.map((f) => f.wire),
        READ_OUTPUT,
        ...(ask ? [ASK_USER] : []),
      ]
    : []

/** What the unified `ToolResultPolicy` and catalog handlers leave on a result's `detail` for the fact. */
interface Kept {
  readonly output?: ToolOutputPayload
  readonly receiptId?: string
  readonly draftId?: string
  readonly media?: readonly MediaAsset[]
}

/** A settled call as the node keeps it, from AgentCore's tool-end trace: its output as kept (or its error) and receipts. */
export const toolFact = (t: ToolTrace): ChatToolCallFact => {
  const kept = t.result.detail as Kept | undefined
  return {
    toolCallId: t.toolCallId,
    name: t.name,
    input: (t.input ?? null) as Schema.Json,
    status: t.status,
    ...(t.result.ok
      ? { output: kept?.output ?? { storage: "inline", value: t.result.value as Schema.Json } }
      : { error: { code: t.result.code, message: t.result.message } }),
    ...(kept?.receiptId !== undefined && { receiptId: kept.receiptId }),
    ...(kept?.draftId !== undefined && { draftId: kept.draftId }),
    ...(kept?.media?.length && { media: kept.media }),
    ms: t.ms,
    ...(t.waitMs !== undefined && { waitMs: t.waitMs }),
  }
}
