import type { FlexibleSchema } from "ai"
import type { Schema } from "effect"
import { standard } from "./call.ts"
export type ToolResult<T = unknown> =
  | { ok: true; value: T; hint?: string; detail?: unknown }
  | { ok: false; code: string; message: string; hint?: string; detail?: unknown }
export interface ToolContext {
  /** Zero-based model request index, shared by every call in that response. */
  step: number
  maxSteps: number
  toolCallId: string
  signal: AbortSignal
}
export interface StageTool {
  description: string
  inputSchema: FlexibleSchema<unknown>
  /** Read-only probe whose result needs a subsequent model turn: refused on the last step, where none follows; its
   *  definition stays in that request, which shares every step's cached prefix (stage.ts). */
  probe?: boolean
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
