// One catalog call, the same from every surface: the binding it needs, the caller's JSON decoded with the operation's
// input schema (exactly its fields), the guard (authorize.ts), the operation, and its answer encoded with its own output
// schema back to JSON. What a surface adds is only its framing (an MCP result, a tool result, a sandbox reply).
import { Effect, Schema } from "effect"
import { CapabilityError, capabilityOf, stripUndefined } from "../capabilities/env.ts"
import { authorizeAndAudit, type CallContext } from "./authorize.ts"
import type { CatalogOp } from "./op.ts"

/** A call's answer: the output as JSON, and the receipt a write left. */
export interface Executed {
  readonly output: Schema.Json
  readonly receiptId?: string
}

type Op<R> = Omit<CatalogOp, "run" | "receipt"> & {
  readonly run: (input: never, ctx: CallContext) => Effect.Effect<unknown, CapabilityError, R>
  readonly receipt?: (output: never) => string | undefined
}

/** The operation's input read from a caller's JSON: exactly its schema's fields, a key it does not name refused. */
export const decodeInput = (op: Pick<CatalogOp, "name" | "input">, raw: unknown) =>
  Schema.decodeUnknownEffect(op.input, { onExcessProperty: "error" })(stripUndefined(raw ?? {})).pipe(
    Effect.mapError(
      (e) =>
        new CapabilityError({
          capability: capabilityOf(op.name),
          code: "rejected",
          message: `${op.name}: ${e.message}`,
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
    if (op.binding === "incident" && !call.incident)
      return yield* new CapabilityError({
        capability: capabilityOf(op.name),
        code: "unavailable",
        message: `${op.name}: it reads the incident a conversation is bound to; this one is bound to none`,
      })
    const encode = Schema.encodeUnknownEffect(op.output)
    const work = Effect.flatMap(op.run(input as never, call), (value) =>
      // an absent optional is a key with `undefined` in process and no key on the wire, as on the input side
      encode(stripUndefined(value)).pipe(
        Effect.map((output): { value: unknown; executed: Executed } => {
          const receiptId = op.receipt?.(value as never)
          // the output schema encodes to JSON: the catalog's schemas are JSON on the wire (registry test)
          return { value, executed: { output: output as Schema.Json, ...(receiptId !== undefined && { receiptId }) } }
        }),
        // oxlint-disable-next-line tavern/no-effect-or-die -- an operation answering outside its own output schema is its bug, not the caller's
        Effect.orDie,
      ),
    )
    const done = yield* authorizeAndAudit(op, call, input, work, (d) => d.executed.receiptId)
    return done.executed
  })

export const execute = <R>(op: Op<R>, raw: unknown, call: CallContext): Effect.Effect<Executed, CapabilityError, R> =>
  Effect.flatMap(decodeInput(op, raw), (input) => executeDecoded(op, input, call))
