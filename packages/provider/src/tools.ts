// What a tool loop calls (tool-loop.ts): a description, an input schema the SDK checks a call against, and the code
// that answers. A tool declares an Effect Schema the SDK checks (`loopTool`), or JSON Schema checked by whoever answers
// (`jsonTool`): a foreign tool, an MCP server's, and a catalog operation of the runtime, which decodes exactly itself.
import { jsonSchema, type FlexibleSchema, type JSONSchema7 } from "ai"
import { Effect, Option, type Schema } from "effect"
import { standard } from "./standard-schema.ts"
import type { ToolResult } from "./tool-result.ts"

export interface ToolContext {
  /** Zero-based model request index, shared by every call in that response. */
  step: number
  /** The run's limit of steps; absent on a run that has none. */
  maxSteps?: number
  toolCallId: string
  /** Aborted when the run stops, times out or is interrupted: a promise tool must honor it. */
  signal: AbortSignal
  /** Register evidence of a successful read only once the loop accepts its response within budget. */
  onAccepted?: (apply: () => void) => void
}
export interface LoopTool {
  description: string
  inputSchema: FlexibleSchema<unknown>
  /** Read-only probe whose result needs a subsequent model turn: refused on the last step, where none follows; its
   *  definition stays in that request, which shares every step's cached prefix (tool-loop.ts). */
  probe?: boolean
  /** How long one call may run before it answers `timeout` and the run goes on without it: what a foreign server, slow
   *  or dead, is held to. */
  timeoutMs?: number
  /** A recoverable outcome is a result; a throw is a defect and fails the run. An Effect is interrupted, a promise has
   *  its signal aborted, when the run stops. */
  execute: (input: unknown, context: ToolContext) => Promise<ToolResult> | Effect.Effect<ToolResult, unknown>
}

/** Retain typed inputs at declaration sites; the heterogeneous registry stays private to the loop. */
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

/** A tool whose schema is JSON Schema, checked by whoever answers it: a foreign server's (MCP), or the tavern's own
 *  catalog operation (runtime catalog/surfaces.ts), which decodes its input exactly itself. A promise that rejects (a
 *  refused connection, a dead server) is a `tool_failed` result the model reads, never a failed run; `timeoutMs`
 *  holds a slow one to a deadline. An Effect answers as it is. */
export const jsonTool = (spec: {
  readonly description: string
  readonly inputSchema: JSONSchema7
  readonly timeoutMs?: number
  readonly probe?: boolean
  readonly execute: (input: unknown, context: ToolContext) => Promise<ToolResult> | Effect.Effect<ToolResult>
}): LoopTool => ({
  description: spec.description,
  inputSchema: jsonSchema(spec.inputSchema),
  ...(spec.timeoutMs !== undefined && { timeoutMs: spec.timeoutMs }),
  ...(spec.probe !== undefined && { probe: spec.probe }),
  execute: (input, context) => {
    const out = spec.execute(input, context)
    return Effect.isEffect(out)
      ? out
      : out.catch((e): ToolResult => ({ ok: false, code: "tool_failed", message: message(e) }))
  },
})

const link = (from: AbortSignal, to: AbortController) => {
  if (from.aborted) to.abort()
  else from.addEventListener("abort", () => to.abort(), { once: true })
}

/** One call of `tool`: its signal aborts with `context.signal` (the run's stop) and with the effect's interruption, and
 *  past `timeoutMs` it answers `timeout` instead of holding the run. A throw or a rejection fails the effect. */
export const runTool = (tool: LoopTool, input: unknown, context: ToolContext): Effect.Effect<ToolResult, unknown> => {
  const ran = Effect.suspend((): Effect.Effect<ToolResult, unknown> => {
    const ac = new AbortController()
    link(context.signal, ac)
    let out: ReturnType<LoopTool["execute"]>
    try {
      out = tool.execute(input, { ...context, signal: ac.signal })
    } catch (e) {
      return Effect.fail(e)
    }
    const answer = out
    return (
      Effect.isEffect(answer)
        ? answer
        : Effect.tryPromise({ try: (signal) => (link(signal, ac), answer), catch: (e) => e })
    ).pipe(Effect.onInterrupt(() => Effect.sync(() => ac.abort())))
  })
  const ms = tool.timeoutMs
  return ms !== undefined && ms > 0
    ? ran.pipe(
        Effect.timeoutOption(ms),
        Effect.map(
          Option.getOrElse((): ToolResult => ({
            ok: false,
            code: "timeout",
            message: `the tool did not answer within ${ms} ms`,
          })),
        ),
      )
    : ran
}

/** Sample the run's cumulative wait around a single serial call, including one cut short by Stop. */
export const startToolTimer = (id: string, waited: () => number = () => 0) => {
  const start = performance.now()
  const before = waited()
  return {
    id,
    elapsed: () => {
      const waitMs = waited() - before
      return { ms: Math.max(0, performance.now() - start - waitMs), ...(waitMs > 0 && { waitMs }) }
    },
  }
}
