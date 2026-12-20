// The catalog's surfaces, each derived purely from the one list of operations (registry.ts) and nothing else: an MCP
// tool and its call result, a tool for the conversation's tool loop, Code Mode's `host.*` declarations and the bridge
// calls behind them, a WebMCP descriptor. A surface frames; the call itself is execute.ts, the same guard and the same
// schemas everywhere.
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { jsonTool, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import { Effect, Schema, SchemaRepresentation } from "effect"
import type { ChatToolGroup } from "../chat.ts"
import { CapabilityError } from "../capabilities/env.ts"
import type { HostTools } from "../sandbox/policy.ts"
import { renderTsType } from "../state-schema.ts"
import type { CallContext } from "./authorize.ts"
import { execute, type Executed } from "./execute.ts"
import { wireToolName, type AnyOp, type Surface } from "./op.ts"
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

/** An input's JSON Schema with an object at its root, as MCP and every provider require of a tool's parameters (a union
 *  of structs comes out as a bare `anyOf`). */
export const toolInputSchema = (op: Pick<AnyOp, "input">): JsonSchema => objectRooted(jsonSchemaOf(op.input))

/** An output's JSON Schema with an object at its root, as MCP requires of `outputSchema` (narrate's is a union). */
export const toolOutputSchema = (op: Pick<AnyOp, "output">): JsonSchema => objectRooted(jsonSchemaOf(op.output))

const objectRooted = (s: JsonSchema): JsonSchema => (s["type"] === "object" ? s : { type: "object", ...s })

/** The operations a surface offers. A conversation's loop sees the direct ones of the groups it enabled; MCP every one
 *  but Code Mode's own; Code Mode all of them; an incident operation only where an incident is bound. */
export const opsFor = <O extends Pick<AnyOp, "tier" | "group" | "binding">>(
  ops: readonly O[],
  where: { readonly surface: Surface; readonly groups?: readonly ChatToolGroup[]; readonly incident?: boolean },
): O[] =>
  ops.filter((op) => {
    if (op.binding === "incident" && !where.incident) return false
    if (where.groups && !where.groups.includes(op.group)) return false
    switch (where.surface) {
      case "codemode":
        return true
      case "chat":
        return op.tier === "direct"
      default:
        return op.tier !== "codemode-only"
    }
  })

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
  const readOnly = !e.mutatesAsset && !e.destructive
  return {
    title: op.title,
    readOnlyHint: readOnly,
    destructiveHint: Boolean(e.destructive),
    idempotentHint: readOnly || Boolean(e.idempotent),
    openWorldHint: Boolean(e.externalNetwork || e.spendsModel),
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
 *  coded `denied`, which the loop keeps as a denied call), the receipt a write left rides the result's `detail`. */
export const loopTools = <R>(
  ops: readonly AnyOp[],
  call: Omit<CallContext, "callId" | "surface">,
): Effect.Effect<Readonly<Record<string, LoopTool>>, never, R> =>
  Effect.map(Effect.context<R>(), (context) =>
    Object.fromEntries(
      ops.map((op): [string, LoopTool] => [
        wireToolName(op.name),
        jsonTool({
          description: op.description,
          inputSchema: toolInputSchema(op),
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

const tsOf = (schema: JsonSchema, indent: number): string => {
  const { $defs, ...root } = schema
  const doc = SchemaRepresentation.toRepresentation(
    SchemaRepresentation.fromJsonSchemaDocument({
      dialect: "draft-2020-12",
      schema: root,
      definitions: ($defs ?? {}) as never,
    }).ast,
  )
  return renderTsType(doc.representation, doc.references, indent)
}

const comment = (text: string, pad: string) => `${pad}/** ${text.replace(/\*\//g, "*\\/").replace(/\s*\n\s*/g, " ")} */`

/** Compact TypeScript declarations of `ops` under one namespace (`host.docs.search(input)`), each a function of its
 *  input's wire form to a promise of its output's, its description above it: what a Code Mode script is written
 *  against, and what a search over the catalog shows. */
export const codeModeDeclarations = (ops: readonly AnyOp[], namespace = "host"): string => {
  type Tree = { fns: AnyOp[]; spaces: Map<string, Tree> }
  const root: Tree = { fns: [], spaces: new Map() }
  for (const op of ops) {
    let at = root
    const path = op.name.split(".")
    for (const seg of path.slice(0, -1)) {
      let next = at.spaces.get(seg)
      if (!next) at.spaces.set(seg, (next = { fns: [], spaces: new Map() }))
      at = next
    }
    at.fns.push(op)
  }
  const render = (name: string, tree: Tree, depth: number): string => {
    const pad = "  ".repeat(depth)
    const inner = "  ".repeat(depth + 1)
    const lines = [`${pad}${depth === 0 ? "declare " : ""}namespace ${name} {`]
    for (const op of tree.fns) {
      lines.push(comment(op.description, inner))
      const fn = op.name.split(".").at(-1)
      lines.push(
        `${inner}function ${fn}(input: ${tsOf(toolInputSchema(op), depth + 1)}): Promise<${tsOf(jsonSchemaOf(op.output), depth + 1)}>;`,
      )
    }
    for (const [seg, sub] of tree.spaces) lines.push(render(seg, sub, depth + 1))
    lines.push(`${pad}}`)
    return lines.join("\n")
  }
  return render(namespace, root, 0)
}

/** The sandbox's bridge over `ops`: each `host.<name>(input)` a call through execute under `call` on the Code Mode
 *  surface (where an ask is a deny: the VM never waits on a person), cancelled with the script. A failure reaches the
 *  script as an error with the code and the masked message. */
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
                // the script reads the error's message: the code first, the message as a model may read it
                Effect.mapError(
                  (e) =>
                    new CapabilityError({
                      capability: e.capability,
                      code: e.code,
                      message: `${e.code}: ${untrustedForModel(e.message)}`,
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
