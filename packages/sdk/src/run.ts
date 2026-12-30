// How an SDK call runs, for work that asks no model: in process (the catalog operation, its input read as a tavern
// reads it), or on a tavern over the wire (remote.ts). No model is bound here: work that asks one runs through
// asking.ts, so a caller of a pure face never loads a model's driver. The plain faces are drawn from the Effect ones:
// a Promise, or a value for work that never waits.
import type { CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { CapabilityName } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { IN_PROCESS, type CatalogOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import {
  capabilityOf,
  CapabilityError,
  CodeSandbox,
  stripUndefined,
} from "@effect-tavern/runtime/src/capabilities/env.ts"
import { Cause, Effect, Exit, Schema } from "effect"
import { door as onTavern, type Tavern } from "./remote.ts"

/** The QuickJS sandbox a card's code runs in (`@effect-tavern/sdk/sandbox`). */
export type Sandbox = CodeSandbox["Service"]

/** Where work that asks no model runs: in process (with the sandbox for a card's code), or on a tavern. */
export interface PureCall {
  readonly tavern?: Tavern
  readonly sandbox?: Sandbox
}

/** A plain call's way to cancel. */
export interface Cancel {
  readonly signal?: AbortSignal
}

const ON = new Set(["model", "decision", "cadence", "sandbox", "tavern", "signal"])
/** The call's own input, without where it runs. */
export const inputOf = <I>(call: object): I => Object.fromEntries(Object.entries(call).filter(([k]) => !ON.has(k))) as I

/** A field the call may hand in compiled (a story's handle: a compiled state, compiled code), passed over as it is. */
export type Compiled = (key: string, value: unknown) => boolean

/** Why a call cannot go to a tavern: it hands in something compiled, which no wire carries. */
export const kept = (name: string, input: object, compiled?: Compiled): CapabilityError | undefined =>
  compiled && Object.entries(input).some(([k, v]) => compiled(k, v))
    ? new CapabilityError({
        capability: capabilityOf(name),
        code: "rejected",
        message: `${name}: a compiled handle stays in process; a tavern takes JSON`,
      })
    : undefined

/** The call on a tavern: its JSON over the wire; a compiled handle stays in process, so it is refused. */
export const onTavernAs = <O>(
  t: Tavern,
  name: string,
  input: object,
  compiled?: Compiled,
  cadence?: CallCadence,
): Effect.Effect<O, CapabilityError> => {
  const refused = kept(name, input, compiled)
  return refused ? Effect.fail(refused) : onTavern<O>(t, name, input, cadence)
}

/** What an operation's input schema is. */
type Input = CatalogOp["input"]
/** An operation as a face calls it: its decoded input, or wider with compiled handles. */
type Op<In extends Input, I, O, R = never> = Pick<
  CatalogOp<string, In, CatalogOp["output"], I, O, R>,
  "name" | "input" | "run"
>

type UnknownDecoder = (u: unknown) => Effect.Effect<unknown, Schema.SchemaError>
const decoderCache = new WeakMap<object, Map<string, UnknownDecoder>>()

const decoderFor = (schema: Input, omitted: ReadonlySet<string>): UnknownDecoder => {
  const key = omitted.size ? [...omitted].sort().join("\0") : ""
  let byKeys = decoderCache.get(schema)
  if (!byKeys) decoderCache.set(schema, (byKeys = new Map()))
  let hit = byKeys.get(key)
  if (!hit) {
    // the handles' own fields are not read: a struct's other fields are
    const read: Input =
      omitted.size && Schema.isSchema(schema) && "fields" in schema
        ? (Schema.Struct(
            Object.fromEntries(Object.entries(schema.fields as Schema.Struct.Fields).filter(([k]) => !omitted.has(k))),
          ) as unknown as Input)
        : schema
    hit = Schema.decodeUnknownEffect(read, { onExcessProperty: "error" })
    byKeys.set(key, hit)
  }
  return hit
}

export { stripUndefined }

/** The call's input read with its operation's schema, exactly its fields, as a tavern reads it; the fields it hands in
 *  `compiled` pass as they are. A refusal names the operation and what was wrong. */
export const decoded = <S extends Input>(
  name: string,
  schema: S,
  input: object,
  compiled?: Compiled,
): Effect.Effect<S["Type"], CapabilityError> => {
  const handles = compiled ? Object.entries(input).filter(([k, v]) => compiled(k, v)) : []
  const keys = new Set(handles.map(([k]) => k))
  const json = stripUndefined(
    handles.length ? Object.fromEntries(Object.entries(input).filter(([k]) => !keys.has(k))) : input,
  )
  return decoderFor(
    schema,
    keys,
  )(json).pipe(
    Effect.map((value): S["Type"] =>
      handles.length ? { ...(value as object), ...Object.fromEntries(handles) } : value,
    ),
    Effect.mapError(
      (e) =>
        new CapabilityError({
          capability: capabilityOf(name) satisfies CapabilityName,
          code: "rejected",
          message: `${name}: ${e.message}`,
        }),
    ),
  )
}

/** The operation's call on what its input decoded to. */
export const through = <In extends Input, I, O, R>(
  d: Op<In, I, O, R>,
  input: object,
  compiled?: Compiled,
): Effect.Effect<O, CapabilityError, R> =>
  // the input schema decodes what `run` takes (op.ts `defineOp` checks it where the operation is made)
  Effect.flatMap(decoded(d.name, d.input, input, compiled), (i) => d.run(i as I, IN_PROCESS))

/** An operation's Effect face for work that asks no model, in process or on a tavern. */
export const pure =
  <In extends Input, I, O>(d: Op<In, I, O>, compiled?: Compiled) =>
  (call: In["Encoded"] & PureCall): Effect.Effect<O, CapabilityError> => {
    const input = inputOf<object>(call)
    if (call.tavern) return onTavernAs<O>(call.tavern, d.name, input, compiled)
    const work = through(d, input, compiled)
    return call.sandbox ? Effect.provideService(work, CodeSandbox, call.sandbox) : work
  }

/** An Effect as a Promise, cancelled by the caller's signal; it rejects with the failure itself. */
export const promised = <A, E>(effect: Effect.Effect<A, E>, { signal }: Cancel = {}): Promise<A> =>
  Effect.runPromise(effect, signal ? { signal } : undefined)

/** Work that never waits, as its value; it throws the failure itself. */
export const settled = <A, E>(effect: Effect.Effect<A, E>): A => {
  const exit = Effect.runSyncExit(effect)
  if (Exit.isSuccess(exit)) return exit.value
  throw Cause.squash(exit.cause)
}

/** The plain face of work that asks a model: a promise, cancelled by its signal. */
export const plain =
  <I, O>(face: (input: I) => Effect.Effect<O, CapabilityError>) =>
  (input: I & Cancel): Promise<O> =>
    promised(face(input), input)

/** The plain face of work that asks no model: its value at once in process (throwing its `CapabilityError`), a promise
 *  of it from a tavern. */
export interface PlainPure<I, O> {
  (input: I & Omit<PureCall, "tavern">): O
  (input: I & { readonly tavern: Tavern } & Cancel): Promise<O>
}
export const plainPure = <I, O>(face: (input: I & PureCall) => Effect.Effect<O, CapabilityError>): PlainPure<I, O> =>
  ((input: I & PureCall & Cancel) => (input.tavern ? promised(face(input), input) : settled(face(input)))) as PlainPure<
    I,
    O
  >
