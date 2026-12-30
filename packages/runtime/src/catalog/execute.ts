// One catalog call, the same from every surface: the binding it needs, the caller's JSON decoded with the operation's
// input schema (exactly its fields), the guard (authorize.ts), the operation, and its answer encoded with its own output
// schema back to JSON. What a surface adds is only its framing (an MCP result, a tool result, a sandbox reply).
import { Context, Effect, Schema } from "effect"
import { CapabilityError, capabilityOf, stripUndefined } from "../capabilities/env.ts"
import { authorizeAndAudit, type CallContext } from "./authorize.ts"
import { inspectHint } from "./declarations.ts"
import type { LibraryChange } from "../outside.ts"
import { offeredOn, type CatalogOp } from "./op.ts"

/** A call's answer: the output as JSON, the receipt a write left, and what it changed. */
export interface Executed {
  readonly output: Schema.Json
  readonly receiptId?: string
  readonly draftId?: string
  readonly changes?: readonly LibraryChange[]
}

/** A chat reports changes on its run stream. External callers notify the connected pages. */
export interface ChangeSink {
  readonly announce: (changes: readonly LibraryChange[]) => Effect.Effect<void>
}
export const ChangesRef: Context.Reference<ChangeSink> = Context.Reference("tavern/catalog/Changes", {
  defaultValue: (): ChangeSink => ({ announce: () => Effect.void }),
})

/** An operation as a call runs it: a catalog operation, or a door a surface opens over the catalog (codemode.ts), whose
 *  run reads the whole call (the caller's authority among it). */
export type GuardedOp<R = never> = Omit<CatalogOp, "run" | "draft" | "receipt" | "changes"> & {
  readonly run: (input: never, ctx: CallContext) => Effect.Effect<unknown, CapabilityError, R>
  readonly draft?: (output: never) => string | undefined
  readonly receipt?: (output: never) => string | undefined
  readonly changes?: (output: never) => readonly LibraryChange[]
}
type Op<R> = GuardedOp<R>

type InputDecoder = ReturnType<typeof Schema.decodeUnknownEffect<CatalogOp["input"]>>
type OutputEncoder = ReturnType<typeof Schema.encodeUnknownEffect<CatalogOp["output"]>>
const inputDecoders = new WeakMap<object, InputDecoder>()
const outputEncoders = new WeakMap<object, OutputEncoder>()

const decoderOf = (schema: CatalogOp["input"]): InputDecoder => {
  let fn = inputDecoders.get(schema)
  if (!fn) {
    fn = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error", errors: "all" })
    inputDecoders.set(schema, fn)
  }
  return fn
}

const encoderOf = (schema: CatalogOp["output"]): OutputEncoder => {
  let fn = outputEncoders.get(schema)
  if (!fn) {
    fn = Schema.encodeUnknownEffect(schema)
    outputEncoders.set(schema, fn)
  }
  return fn
}

/** The operation's input read from a caller's JSON: exactly its schema's fields, a key it does not name refused. */
export const decodeInput = (op: Pick<CatalogOp, "name" | "input">, raw: unknown) =>
  decoderOf(op.input)(stripUndefined(raw ?? {})).pipe(
    Effect.mapError(
      (e) =>
        new CapabilityError({
          capability: capabilityOf(op.name),
          code: "rejected",
          message: `${op.name}: ${e.message}${inspectHint(e.issue)}`,
        }),
    ),
  )

/** The call on an input already decoded with the operation's schema (a surface that answers a bad input before it
 *  commits to an answer, as the HTTP door's stream does), behind the guard. */
export const executeDecoded = <R>(
  op: Op<R>,
  input: unknown,
  call: CallContext,
): Effect.Effect<Executed, CapabilityError, R> =>
  Effect.gen(function* () {
    if (!offeredOn(op, call.surface))
      return yield* new CapabilityError({
        capability: capabilityOf(op.name),
        code: "denied",
        message: `${op.name}: it cannot be called through ${call.surface}`,
      })
    if (op.binding === "incident" && !call.incident)
      return yield* new CapabilityError({
        capability: capabilityOf(op.name),
        code: "unavailable",
        message: `${op.name}: it reads the incident a conversation is bound to; this one is bound to none`,
      })
    const encode = encoderOf(op.output)
    const work = Effect.flatMap(op.run(input as never, call), (value) =>
      // an absent optional is a key with `undefined` in process and no key on the wire, as on the input side
      encode(stripUndefined(value)).pipe(
        Effect.map((output): { value: unknown; executed: Executed } => {
          const receiptId = op.receipt?.(value as never)
          const draftId = op.draft?.(value as never)
          const changes = op.changes?.(value as never)
          // the output schema encodes to JSON: the catalog's schemas are JSON on the wire (registry test)
          return {
            value,
            executed: {
              output: output as Schema.Json,
              ...(receiptId !== undefined && { receiptId }),
              ...(draftId !== undefined && { draftId }),
              ...(changes?.length && { changes }),
            },
          }
        }),
        // oxlint-disable-next-line tavern/no-effect-or-die -- an operation answering outside its own output schema is its bug, not the caller's
        Effect.orDie,
      ),
    )
    const done = yield* authorizeAndAudit(op, call, input, work, (d) => d.executed.receiptId)
    if (done.executed.changes) yield* (yield* ChangesRef).announce(done.executed.changes)
    return done.executed
  })

export const execute = <R>(op: Op<R>, raw: unknown, call: CallContext): Effect.Effect<Executed, CapabilityError, R> =>
  Effect.flatMap(decodeInput(op, raw), (input) => executeDecoded(op, input, call))
