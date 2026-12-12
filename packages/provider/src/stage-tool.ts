import type { FlexibleSchema } from "ai"
import type { Schema } from "effect"
import { standard } from "./call.ts"
export type ToolResult<T = unknown> =
  | { ok: true; value: T; detail?: unknown }
  | { ok: false; code: string; message: string; detail?: unknown }
export interface ToolContext {
  toolCallId: string
  signal: AbortSignal
}
export interface StageTool {
  description: string
  inputSchema: FlexibleSchema<unknown>
  execute: (input: unknown, context: ToolContext) => Promise<ToolResult>
}
/** Retain typed inputs at declaration sites; the heterogeneous registry stays private to the runner. */
export const stageTool = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  description: string,
  execute: (input: S["Type"], context: ToolContext) => Promise<ToolResult>,
  options?: Parameters<typeof standard>[1],
): StageTool => ({
  description,
  inputSchema: standard(schema, options),
  execute: (input, context) => execute(input, context), // SDK has decoded input through inputSchema
})
