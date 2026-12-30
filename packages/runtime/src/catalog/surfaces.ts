// The catalog's surfaces, each derived purely from the one list of operations (registry.ts) and nothing else: an MCP
// tool and its call result, a tool for the conversation's tool loop, the bridge calls behind Code Mode's `host.*`, a
// WebMCP descriptor. What a model reads of an operation before calling it is declarations.ts. A surface frames; the call
// itself is execute.ts, the same guard and the same schemas everywhere.
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { jsonTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import { Effect, Schema } from "effect"
import { CapabilityError } from "../capabilities/env.ts"
import type { HostTools } from "../sandbox/policy.ts"
import type { CallContext } from "./authorize.ts"
import { wireInput } from "./declarations.ts"
import { execute, type Executed, type GuardedOp } from "./execute.ts"
import { offeredOn, wireToolName, type AnyOp, type Binding, type Surface } from "./op.ts"
import { untrustedForModel } from "./untrusted.ts"

/** A JSON Schema (2020-12) object. */
export type JsonSchema = { readonly [k: string]: Schema.Json }

const schemas = new WeakMap<object, JsonSchema>()

/** A schema's wire form as JSON Schema 2020-12, its definitions under `$defs`; made once per schema. */
export const jsonSchemaOf = (schema: Schema.Top): JsonSchema => {
  let hit = schemas.get(schema)
  if (!hit) {
    const doc = Schema.toJsonSchemaDocument(schema)
    const defs = Object.keys(doc.definitions).length ? { $defs: doc.definitions } : {}
    hit = { ...doc.schema, ...defs } as JsonSchema
    schemas.set(schema, hit)
  }
  return hit
}

const inputs = new WeakMap<object, JsonSchema>()

/** An input's JSON Schema with an object at its root, as MCP and every provider require of a tool's parameters (a union
 *  of structs comes out as a bare `anyOf`). */
export const toolInputSchema = (op: Pick<AnyOp, "input">): JsonSchema => {
  let hit = inputs.get(op.input)
  if (!hit) {
    hit = objectRooted(wireInput(op.input))
    inputs.set(op.input, hit)
  }
  return hit
}

/** An output's JSON Schema with an object at its root, as MCP requires of `outputSchema` (narrate's is a union). */
export const toolOutputSchema = (op: Pick<AnyOp, "output">): JsonSchema => objectRooted(jsonSchemaOf(op.output))

const objectRooted = (s: JsonSchema): JsonSchema => (s["type"] === "object" ? s : { type: "object", ...s })

/** Chat exposes direct tools. Other surfaces also see deferred operations. An operation bound to a conversation or an
 *  incident is offered only `within` it, and one that names its surfaces on those alone. */
export const opsFor = <O extends Pick<AnyOp, "tier" | "binding" | "surfaces">>(
  ops: readonly O[],
  { surface, within = [] }: { readonly surface: Surface; readonly within?: readonly Binding[] },
): O[] =>
  ops.filter(
    (op) =>
      offeredOn(op, surface) &&
      (!op.binding || within.includes(op.binding)) &&
      (surface !== "chat" || op.tier === "direct"),
  )

// ── MCP (2026-07-28) ────────────────────────────────────────────────────────────────────────────────────────────────

export interface McpToolAnnotations {
  readonly title: string
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

export interface McpTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: JsonSchema
  readonly outputSchema: JsonSchema
  readonly annotations: McpToolAnnotations
}

/** The annotations, every hint stated (the spec's defaults are the cautious ones: destructive, open world). An operation
 *  that writes nothing is read-only, and so idempotent; a model call is open world, its answer the model's. */
export const mcpAnnotations = (op: Pick<AnyOp, "title" | "effects">): McpToolAnnotations => {
  const e = op.effects
  const readOnly = !e.mutatesAsset
  return {
    title: op.title,
    readOnlyHint: readOnly,
    destructiveHint: false,
    idempotentHint: readOnly || Boolean(e.idempotent),
    openWorldHint: Boolean(e.spendsModel),
  }
}

/** An operation as an MCP tool: its own name (dots are MCP name characters), input and output schemas, annotations. */
export const mcpTool = (op: AnyOp): McpTool => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toolInputSchema(op),
  outputSchema: toolOutputSchema(op),
  annotations: mcpAnnotations(op),
})

export interface McpCallToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[]
  readonly structuredContent?: Schema.Json
  readonly isError: boolean
}

/** A call's outcome as an MCP tool result: the output as `structuredContent` and, as the spec asks for older clients,
 *  serialized in a text block; a failure as a tool execution error the model can read and correct. */
export const mcpCallResult = (outcome: Executed | CapabilityError): McpCallToolResult =>
  "output" in outcome
    ? {
        content: [{ type: "text", text: JSON.stringify(outcome.output) }],
        structuredContent: outcome.output,
        isError: false,
      }
    : { content: [{ type: "text", text: `${outcome.code}: ${untrustedForModel(outcome.message)}` }], isError: true }

// ── The conversation's tool loop ────────────────────────────────────────────────────────────────────────────────────

/** The loop's tools over `ops`, by their provider-safe names (provider tools.ts `LoopTool`), bound to the context they
 *  are made in (the models, the sandbox, the audit the conversation provides) and to `call`: each call is `execute`
 *  under it with the tool call's id, its scope read at that moment and a person asked through `call.approvals`. A
 *  tool never fails: a refusal or an error is a result the model reads (its message masked and defanged; a refusal
 *  coded `denied`, which the loop keeps as a denied call), the receipt a write left rides the result's `detail`. The
 *  schema is the operation's own whatever the model: what a vendor takes of it is the provider's (wire-schema.ts). */
export const loopTools = <R>(
  ops: readonly GuardedOp<R>[],
  call: Omit<CallContext, "callId" | "surface">,
  execMs?: number,
): Effect.Effect<Readonly<Record<string, LoopTool>>, never, R> =>
  Effect.map(Effect.context<R>(), (context) =>
    Object.fromEntries(
      ops.map((op): [string, LoopTool] => [
        wireToolName(op.name),
        jsonTool({
          description: op.description,
          inputSchema: toolInputSchema(op),
          ...(execMs !== undefined && { execMs }),
          execute: (input, { toolCallId }) =>
            Effect.provideContext(
              execute<R>(op, input, { ...call, surface: "chat", callId: toolCallId }).pipe(
                Effect.map(({ output, receiptId, draftId }): ToolResult => ({
                  ok: true,
                  value: output,
                  ...((receiptId !== undefined || draftId !== undefined) && {
                    detail: {
                      ...(receiptId !== undefined && { receiptId }),
                      ...(draftId !== undefined && { draftId }),
                    },
                  }),
                })),
                Effect.catch((e): Effect.Effect<ToolResult> =>
                  Effect.succeed({ ok: false, code: e.code, message: untrustedForModel(e.message) }),
                ),
              ),
              context,
            ),
        }),
      ]),
    ),
  )

// ── Code Mode ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The sandbox's bridge over `ops`: each `host.<name>(input)` a call through execute under `call` on the Code Mode
 *  surface (where an ask is a deny: the VM never waits on a person), cancelled with the script. A failure reaches the
 *  script as an Error with the masked message, its `code` (and a model call's `fault`) as properties, as a direct
 *  call's error has them (sandbox policy.ts `refusalOf`). */
export const codeModeTools = <R>(
  ops: readonly AnyOp[],
  call: Omit<CallContext, "surface">,
): Effect.Effect<HostTools, never, R> =>
  Effect.map(Effect.context<R>(), (context) =>
    Object.fromEntries(
      ops.map((op) => [
        op.name,
        (args: readonly (Schema.Json | undefined)[], signal: AbortSignal) =>
          Effect.runPromise(
            Effect.provideContext(
              execute<R>(op, args[0] ?? {}, { ...call, surface: "codemode" }).pipe(
                Effect.map((d) => d.output),
                // the script reads the message as a model may read it
                Effect.mapError(
                  (e) =>
                    new CapabilityError({
                      capability: e.capability,
                      code: e.code,
                      message: untrustedForModel(e.message),
                      ...(e.fault !== undefined && { fault: e.fault }),
                    }),
                ),
              ),
              context,
            ),
            { signal },
          ),
      ]),
    ),
  )

// ── WebMCP ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** An operation as a page registers it with `document.modelContext.registerTool` (M5): its execute is the page's own,
 *  calling the host, so the descriptor carries no function. */
export const webMcpTool = (op: AnyOp) => ({
  name: op.name,
  description: op.description,
  inputSchema: toolInputSchema(op),
  annotations: { readOnlyHint: mcpAnnotations(op).readOnlyHint },
})
