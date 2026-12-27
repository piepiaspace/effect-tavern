// What a multi-step AgentCore run declares to the provider wire: a description, an input schema the SDK checks a call
// against, and the handler the runtime executes. A tool declares an Effect Schema (`loopTool`), or JSON Schema checked
// by whoever answers (`jsonTool`): a foreign tool, an MCP server's, and a catalog operation of the runtime.
import { asSchema, jsonSchema, type FlexibleSchema, type JSONSchema7 } from "ai"
import { Effect, type Schema } from "effect"
import { standard } from "./standard-schema.ts"
import type { ToolResult } from "./tool-result.ts"

export interface ToolProgressUpdate {
  readonly label?: string
  readonly current?: number
  readonly total?: number
  readonly deltaText?: string
  readonly parentToolCallId?: string
}

export interface ToolContext {
  /** Zero-based model request index, shared by every call in that response. */
  step: number
  /** The run's limit of steps; absent on a run that has none. */
  maxSteps?: number
  toolCallId: string
  /** Aborted when the run stops, times out or is interrupted: a promise tool must honor it. */
  signal: AbortSignal
  /** Register evidence of a successful read only once the runner accepts its unclipped response within budget. */
  onAccepted?: (apply: () => void) => void
  /** True during the Finalize Reserve step of a tool-completion stage. */
  finalizeReserve?: boolean
  /** Emit throttled progress updates while a long tool runs (also resets `idleMs`). */
  onUpdate?: (progress: ToolProgressUpdate) => void
}

export interface LoopTool {
  description: string
  inputSchema: FlexibleSchema<unknown>
  /** Read-only probe whose result needs a subsequent model turn: refused on the Finalize Reserve / last step, where
   *  none follows; its definition stays in that request so every step shares the cached prefix. */
  probe?: boolean
  /** Hard execution ceiling, independent of model and human-wait time. */
  execMs?: number
  /** Idle ceiling reset by each `onUpdate` progress report. */
  idleMs?: number
  /** Legacy alias for `execMs`. */
  timeoutMs?: number
  /** A recoverable outcome is a result; a throw is a defect and fails the run. An Effect is interrupted, a promise has
   *  its signal aborted, when the run stops. */
  execute: (input: unknown, context: ToolContext) => Promise<ToolResult> | Effect.Effect<ToolResult, unknown>
}

/** Retain typed inputs at declaration sites; the heterogeneous registry stays private to the runner. */
export const loopTool = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  description: string,
  execute: (input: S["Type"], context: ToolContext) => Promise<ToolResult> | Effect.Effect<ToolResult, unknown>,
  options?: Parameters<typeof standard>[1],
): LoopTool => ({
  description,
  inputSchema: standard(schema, options),
  execute: (input, context) => execute(input, context), // SDK has decoded input through inputSchema
})

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Resolve a tool's FlexibleSchema into plain JSON Schema (keeps `"ai"` confined to `packages/provider`). */
export const toolJsonSchema = async (inputSchema: FlexibleSchema<unknown>): Promise<unknown> =>
  asSchema(inputSchema).jsonSchema

/** A tool whose schema is JSON Schema, checked by whoever answers it: a foreign server's (MCP), or the tavern's own
 *  catalog operation (runtime catalog/surfaces.ts), which decodes its input exactly itself. A promise that rejects (a
 *  refused connection, a dead server) is a `tool_failed` result the model reads, never a failed run. */
export const jsonTool = (spec: {
  readonly description: string
  readonly inputSchema: JSONSchema7
  readonly execMs?: number
  readonly idleMs?: number
  readonly timeoutMs?: number
  readonly probe?: boolean
  readonly execute: (input: unknown, context: ToolContext) => Promise<ToolResult> | Effect.Effect<ToolResult>
}): LoopTool => ({
  description: spec.description,
  inputSchema: jsonSchema(spec.inputSchema),
  ...(spec.execMs !== undefined && { execMs: spec.execMs }),
  ...(spec.idleMs !== undefined && { idleMs: spec.idleMs }),
  ...(spec.timeoutMs !== undefined && { timeoutMs: spec.timeoutMs }),
  ...(spec.probe !== undefined && { probe: spec.probe }),
  execute: (input, context) => {
    const out = spec.execute(input, context)
    return Effect.isEffect(out)
      ? out
      : out.catch((e): ToolResult => ({ ok: false, code: "tool_failed", message: message(e) }))
  },
})
