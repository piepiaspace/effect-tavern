// A tool of the caller's own, for a role's loop: what it takes as an Effect Schema or a JSON Schema, and what it does
// as plain code. What it returns goes to the model as JSON; what it throws, as a failure the model reads and can work
// around. A result over 8 KiB is kept whole and handed over a page at a time, `read_output` reading the rest.
import { jsonTool, loopTool, type LoopTool, type ToolContext } from "@effect-tavern/provider/src/tools.ts"
import type { ToolResult } from "@effect-tavern/provider/src/tool-result.ts"
import { compileJsonSchema } from "@effect-tavern/runtime/src/state-schema.ts"
import { Cause, Effect, Schema } from "effect"

export type { LoopTool as AgentTool, ToolContext } from "@effect-tavern/provider/src/tools.ts"

type InputSchema = Schema.Top & Schema.ConstraintDecoder<unknown>
type JsonObject = Readonly<Record<string, Schema.Json>>

interface Does<I> {
  /** What the model is told the tool is for. */
  readonly description: string
  /** What a call does. `onUpdate` in its context reports progress, `signal` aborts when the run stops. */
  readonly execute: (input: I, context: ToolContext) => unknown
  /** It only looks something up: refused in a loop's last request, where no turn is left to read the answer. */
  readonly probe?: boolean
  /** The longest one call may take, and the longest it may go with no progress reported. */
  readonly execMs?: number
  readonly idleMs?: number
}

const failed = (error: unknown): ToolResult => ({
  ok: false,
  code:
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : "tool_failed",
  message: error instanceof Error ? error.message : String(error),
})

/** A tool's Effect needs nothing: what it uses, the caller has given it. */
const isEffect = (out: unknown): out is Effect.Effect<unknown, unknown> => Effect.isEffect(out)

/** `work`'s value or failure as the model reads it; a run that stops still interrupts it. */
const answered = (work: () => unknown): Effect.Effect<ToolResult> =>
  Effect.suspend((): Effect.Effect<unknown, unknown> => {
    const out = work()
    if (isEffect(out)) return out
    return out instanceof Promise ? Effect.tryPromise({ try: () => out, catch: (e) => e }) : Effect.succeed(out)
  }).pipe(
    Effect.map((value): ToolResult => ({ ok: true, value: value === undefined ? null : value })),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(cause as Cause.Cause<never>)
        : Effect.succeed(failed(Cause.squash(cause))),
    ),
  )

interface Typed<S extends InputSchema> extends Does<S["Type"]> {
  /** What a call takes. An Effect Schema also types `execute`'s input. */
  readonly input: S
}
interface Plain extends Does<JsonObject> {
  /** A JSON Schema of an object. A call is checked against it, but it types nothing: `execute` reads each field as
   *  JSON. An Effect Schema types them. */
  readonly input: JsonObject
}
const isTyped = (tool: Typed<InputSchema> | Plain): tool is Typed<InputSchema> => Schema.isSchema(tool.input)

export function agentTool<S extends InputSchema>(tool: Typed<S>): LoopTool
export function agentTool(tool: Plain): LoopTool
export function agentTool(tool: Typed<InputSchema> | Plain): LoopTool {
  const { description, probe, execMs, idleMs } = tool
  const limits = {
    ...(probe !== undefined && { probe }),
    ...(execMs !== undefined && { execMs }),
    ...(idleMs !== undefined && { idleMs }),
  }
  if (isTyped(tool)) {
    const { input, execute } = tool
    return { ...loopTool(input, description, (value, context) => answered(() => execute(value, context))), ...limits }
  }
  const { input, execute } = tool
  if (input["type"] !== "object") throw new TypeError('a tool takes an object: its input opens with type "object"')
  // the model is shown the schema as written; a call is checked against it here
  const check = Schema.decodeUnknownEffect(compileJsonSchema(input) as Schema.Codec<JsonObject>)
  return jsonTool({
    description,
    inputSchema: input,
    ...limits,
    execute: (value, context) =>
      Effect.matchEffect(check(value), {
        onFailure: (e) => Effect.succeed<ToolResult>({ ok: false, code: "invalid_tool_call", message: e.message }),
        onSuccess: (given) => answered(() => execute(given, context)),
      }),
  })
}
