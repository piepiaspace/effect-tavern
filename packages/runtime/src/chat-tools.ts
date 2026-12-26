// Agent's tools (#352): the catalog's direct operations that spend no additional model calls, with diagnostics
// only on a chat the host bound to an incident. Each call passes the one guard
// (catalog/authorize.ts) with the scope read at that moment and a person asked through the run's gate; the
// conversation's own paging tool, which reads a kept-apart output back by its hash; and the trimmer every result passes
// before anything keeps it, so the trace, the events, the node and the model's next request all hold one form.
import type { ExternalTools, ForeignTool } from "./external-mcp.ts"
import { foreignLoopTool } from "./external-tools.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { ToolCallRequest, ToolTrace } from "@effect-tavern/provider/src/tool-events.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { loopTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import { Context, Effect, Option, Schema } from "effect"
import type { ChatBodies } from "./attachment-cas.ts"
import type { ScopePreset } from "./catalog/authorize.ts"
import type { ChatIncidentGrant, ChatSettings, ChatToolCallFact, ToolOutputPayload } from "./chat.ts"
import { outputForModel, READ_OUTPUT, trimToolOutput, type BlobSink } from "./chat-fold.ts"
import { ASK_USER, askUser } from "./chat-ask.ts"
import type { ChatQuestion, ChatAnswer } from "./chat-protocol.ts"
import { ChangesRef, type ChangeSink, type GuardedOp } from "./catalog/execute.ts"
import { catalogDoors } from "./catalog/codemode.ts"
import type { Approvals } from "./catalog/authorize.ts"
import { wireToolName, type AnyOp, type Binding, type OpPorts } from "./catalog/op.ts"
import { loopTools, opsFor } from "./catalog/surfaces.ts"
import { utf8End } from "./context-engine/evidence.ts"
import { ObjectId, type StoryId } from "./ids.ts"
import type { RunSignal } from "./run-signal.ts"

/** A page of a kept-apart output, at most this many UTF-8 bytes: small enough to stay inline itself. */
const PAGE_BYTES = 8 * 1024

/** A run can ask for approval or choices. An unattended run gets no answer to either. */
export type ChatSignal = Pick<RunSignal<ChatQuestion, ChatAnswer>, "waitMs" | "stopped" | "onStop" | "ask">

/** The catalog as the host lends it to its conversations: the operations (registry.ts `catalog`), the ports onto its
 *  stores, and the services the operations run against (the models, the sandbox, the audit). */
export interface ChatCatalog {
  readonly external?: ExternalTools
  readonly ops: readonly AnyOp[]
  readonly ports: OpPorts
  readonly services?: Context.Context<unknown>
  /** The conversation these tools are lent to, by the host: a receipt or a draft a call leaves names it. */
  readonly conversation?: StoryId | undefined
}

/** A single catalog for Agent and its sandbox. Playground has neither, even on a bound incident. */
export const chatOps = (
  catalog: ChatCatalog | undefined,
  settings: ChatSettings,
  grant: ChatIncidentGrant | undefined,
): GuardedOp<unknown>[] => {
  if (!catalog || settings.mode !== "agent") return []
  const within: Binding[] = ["conversation", ...(grant ? ["incident" as const] : [])]
  const ops = opsFor(catalog.ops, { surface: "codemode", within }).filter((op) => !op.effects.spendsModel)
  return [...opsFor(ops, { surface: "chat", within }), ...catalogDoors(ops, "chat")]
}

/** The tool names a run offers for `ops`, as the snapshot and the protocol check read them: the operations' wire names,
 *  the external tools mounted beside them, the paging tool and the player question tool. */
export const chatToolNames = (ops: readonly GuardedOp<unknown>[], foreign: readonly ForeignTool[] = []): string[] =>
  ops.length || foreign.length
    ? [...ops.map((op) => wireToolName(op.name)), ...foreign.map((f) => f.wire), READ_OUTPUT, ASK_USER]
    : []

/** `text` from character `offset`, as much as fits in `maxBytes` of UTF-8, a surrogate pair never split; `nextOffset`
 *  where the next page starts, absent on the last. */
export const pageOf = (text: string, offset: number, maxBytes = PAGE_BYTES) => {
  const from = Math.max(0, Math.min(Math.floor(offset), text.length))
  const end = utf8End(text, from, maxBytes)
  return {
    text: text.slice(from, end),
    offset: from,
    ...(end < text.length && { nextOffset: end }),
    length: text.length,
  }
}

const ReadInput = Schema.Struct({
  hash: ObjectId,
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})

/** The paging tool over what `read` finds by hash (this run's outputs, then the conversation's kept outputs and attachments). */
export const readOutputTool = (read: (hash: ObjectId) => string | undefined): LoopTool =>
  loopTool(
    ReadInput,
    "Read a large tool output or an omitted conversation attachment a page at a time, by the blob hash named in its " +
      "excerpt or omitted attachment tag. Start at offset 0 (or leave it out) and continue from nextOffset until it is absent.",
    ({ hash, offset }) => {
      const text = read(hash)
      return Effect.succeed<ToolResult>(
        text === undefined
          ? {
              ok: false,
              code: "not_found",
              message: `no output or attachment is kept under ${hash} in this conversation`,
            }
          : { ok: true, value: pageOf(text, offset ?? 0) },
      )
    },
  )

/** What the trimmer leaves on a result's `detail` for the fact: the output as kept, and the receipt a write left. */
interface Kept {
  readonly output: ToolOutputPayload
  readonly receiptId?: string
  readonly draftId?: string
}

/** Every ran call's result before anything keeps it (the loop's `rewriteResult`): a value as its kept form
 *  (`trimToolOutput`, the whole of a large one put in `sink`), which the model reads as its excerpt and a pointer
 *  (`outputForModel`); a page the paging tool read stays whole (it is bounded already); an error as its code and
 *  message. Nothing else rides (no hint), so a later turn rebuilds the same result from the fact alone. */
export const chatResult =
  (sink: BlobSink) =>
  (result: ToolResult, call: ToolCallRequest): Effect.Effect<ToolResult> =>
    Effect.sync(() => {
      if (!result.ok) return { ok: false, code: result.code, message: result.message }
      const value = result.value as Schema.Json
      const output: ToolOutputPayload =
        call.name === READ_OUTPUT ? { storage: "inline", value } : trimToolOutput(value, sink)
      const { receiptId, draftId } = (result.detail as Partial<Kept> | undefined) ?? {}
      const detail: Kept = {
        output,
        ...(typeof draftId === "string" && { draftId }),
        ...(typeof receiptId === "string" && { receiptId }),
      }
      return { ok: true, value: outputForModel(output), detail }
    })

/** A settled call as the node keeps it, from the loop's trace: its output as kept (or its error), its receipt. */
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
    ms: t.ms,
    ...(t.waitMs !== undefined && { waitMs: t.waitMs }),
  }
}

/** The guard's approval seam on a run's signal: the question put on the gate, its answer the decision; none (nobody to
 *  ask, the run stopped or over) is a refusal. */
const approvalsOf = (ask: ChatSignal["ask"], enableAutoApply: () => void): Approvals => ({
  request: (r) =>
    ask({
      kind: "approval",
      toolCallId: r.callId ?? "",
      op: r.op,
      title: r.title,
      because: r.because,
      input: (r.input ?? null) as Schema.Json,
    }).pipe(
      Effect.map(
        Option.match({
          onNone: () => ({ approved: false as const, reason: "nobody answered" }),
          onSome: (answer) => {
            if (answer.kind !== "approval" || !answer.approve)
              return { approved: false as const, reason: "the player said no" }
            if (answer.enableAutoApply) enableAutoApply()
            return { approved: true as const }
          },
        }),
      ),
    ),
})

/** A run's tools: `ops` guarded under the scope `scope` reads at each call and the grant, asking
 *  through `signal`; the external tools under the same guard, what they make held by `lease`; the paging tool and the
 *  attachments port over `bodies`; and the player question tool. */
export const chatTools = (spec: {
  readonly enableAutoApply: () => void
  readonly foreign: readonly ForeignTool[]
  readonly lease: string
  readonly format: Format
  readonly changes: ChangeSink
  readonly catalog: ChatCatalog | undefined
  readonly ops: readonly GuardedOp<unknown>[]
  readonly scope: () => ScopePreset
  readonly grant: ChatIncidentGrant | undefined
  readonly signal: ChatSignal
  readonly bodies: ChatBodies
}): Effect.Effect<Readonly<Record<string, LoopTool>>> => {
  const { catalog, foreign } = spec
  if (!catalog || (!spec.ops.length && !foreign.length)) return Effect.succeed({})
  const call = {
    authority: { kind: "scope" as const, scope: Effect.sync(spec.scope) },
    approvals: approvalsOf(spec.signal.ask, spec.enableAutoApply),
    ports: {
      ...catalog.ports,
      attachments: {
        list: () => Effect.sync(spec.bodies.attachments),
        read: (hash: ObjectId) => Effect.sync(() => spec.bodies.attachment(hash)),
      },
    },
    ...(spec.grant && { incident: spec.grant }),
    ...(catalog.conversation !== undefined && { conversation: catalog.conversation }),
  }
  const services = catalog.services ?? (Context.empty() as Context.Context<unknown>)
  return loopTools<unknown>(spec.ops, call, spec.format).pipe(
    Effect.map((tools) => ({
      ...tools,
      ...Object.fromEntries(foreign.map((f) => [f.wire, foreignLoopTool(f, spec.lease, call, services)])),
      [READ_OUTPUT]: readOutputTool(spec.bodies.read),
      [ASK_USER]: askUser(spec.signal.ask),
    })),
    Effect.provideService(ChangesRef, spec.changes),
    Effect.provideContext(services),
  )
}
