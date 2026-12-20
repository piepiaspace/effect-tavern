// What every capability runs against, and nothing else: the run's stop signal, where its calls report, the models it
// may ask, and the sandbox that runs card code. A capability called alone needs none of the references (each has a
// default) and only the services its work uses: a pure one (PromptCompiler, WorldEngine) needs none at all.
// provider modules by path: its barrel carries developer-machine helpers (dev.ts) no browser may load
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { ModelError, type Usage } from "@effect-tavern/provider/src/fault.ts"
import type { BoundDecision, Question } from "@effect-tavern/provider/src/decide.ts"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import type { ToolLoopOptions } from "@effect-tavern/provider/src/tool-events.ts"
import { readFault } from "@effect-tavern/provider/src/fault.ts"
import type { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { Cause, Context, Effect, Option, Schema } from "effect"
import type { Line } from "../decision.ts"
import type { Hat } from "../fragment.ts"
import type { callsFor, Decided } from "../pipeline/calls.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { Event, Phase } from "../session.ts"
import { Rejected } from "../rejected.ts"
import { compileCardLogic, type PureInvoker } from "../state-check.ts"

/** A signal nobody sends, with no state of its own: a Reference's default is made once and kept, so it must never be
 *  `unsignalled()` (whose skips would leak from one run to the next). A run that can be stopped provides its own
 *  (signal.ts `makeSignal`). */
export const NEVER_STOPPED_SIGNAL: TurnSignal = {
  isStopped: Effect.succeed(false),
  stopped: () => false,
  onStop: Effect.never,
  onSkip: () => Effect.never,
}

export const TurnSignalRef: Context.Reference<TurnSignal> = Context.Reference("tavern/TurnSignal", {
  defaultValue: () => NEVER_STOPPED_SIGNAL,
})

/** What a capability's work reports as it goes: a stage starting, prose streaming, a call landing or failing. */
export type CapabilityTraceEvent = Extract<Event, { kind: "stage" | "delta" | "call" }>

export interface TraceSink {
  readonly emit: (event: CapabilityTraceEvent) => Effect.Effect<void>
  /** The wire exchanges of a stage's calls, as they happen; none is watched without it. */
  readonly observe?: (phase: Phase, via?: "decision") => OnExchange
}

export const TraceSinkRef: Context.Reference<TraceSink> = Context.Reference("tavern/TraceSink", {
  defaultValue: (): TraceSink => ({ emit: () => Effect.void }),
})

export type ModelRouteSlot = Phase
/** What a model call can fail with before or while it asks. */
export type ModelFailure = ModelError | NoModel | ConnectionError

type Calls = ReturnType<typeof callsFor>
/** What a call reports of what it asked: the theater product it generates, the products asked, what ran it, the task. */
/** What a call reports of what it asked; `task` the one off-stage job this runtime runs by name (the log keeps any). */
export type CallAbout = Pick<Extract<Event, { kind: "call" }>, "product" | "asks" | "mode"> & {
  readonly task?: "dream"
}
type ObjectSchema = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

/** The models a capability may ask and how each call is made and reported (pipeline/calls.ts, bound to the run's
 *  `TraceSinkRef` and `TurnSignalRef`). capabilities/router.ts makes one: over a story's calls, or over models a
 *  caller hands in. */
export class ModelRouter extends Context.Service<
  ModelRouter,
  {
    /** The model a slot runs on, as the call that resolves it reports a failure. */
    readonly modelFor: (slot: ModelRouteSlot, about?: CallAbout) => Effect.Effect<Model, NoModel | ConnectionError>
    /** The decision model a slot's pre-checks run on, when one is bound. */
    readonly decision: (slot: ModelRouteSlot) => Effect.Effect<BoundDecision | undefined, ModelFailure>
    readonly hasDecision: () => boolean
    /** A connection's hat by id. */
    readonly hat: (id: string) => Hat | undefined
    /** A structured answer from the slot's model, announced before and reported after. */
    readonly object: <S extends ObjectSchema>(
      slot: ModelRouteSlot,
      schema: S,
      messages: (model: Model) => Message[],
      about?: CallAbout & {
        readonly resolved?: Model
        readonly validate?: (value: S["Type"]) => void
        readonly spoken?: boolean
      },
    ) => Effect.Effect<S["Type"], ModelFailure>
    /** One pass on the decision model: its settled value, or none (no decision model, a failed or blocked call, an
     *  answer that settles nothing). `exposure`: the pass sends the scene's text whole or a slice of it, which a
     *  host that remembers refusals (backoff.ts) may hold back. */
    readonly decide: <V>(
      slot: "lookup" | "direct" | "polish" | "record",
      state: string,
      questions: Record<string, Question>,
      read: (
        answers: Readonly<Record<string, unknown>>,
        mode: BoundDecision["mode"],
      ) => { lines: Line[]; value?: V; delivered?: string[] },
      options?: {
        readonly semantic?: boolean
        readonly decided?: Decided
        readonly onUnsettled?: "escalate" | "skip"
        readonly onError?: (info: { readonly blocked: boolean; readonly error: string }) => void
        readonly exposure?: "full" | "slice"
      },
    ) => Effect.Effect<V | undefined, ModelError>
    /** A tool loop on the slot's model (sandbox Code Mode). */
    readonly native: (
      slot: "lookup" | "direct" | "record",
      messages: (model: Model) => Message[],
      options: ToolLoopOptions,
      about?: CallAbout & { readonly extraUsage?: () => Usage; readonly resolved?: Model },
    ) => ReturnType<Calls["native"]>
  }
>()("tavern/ModelRouter") {}

/** The QuickJS sandbox card code runs in: pure logic (normalize, derive, act) and off-stage Code Mode. */
export class CodeSandbox extends Context.Service<
  CodeSandbox,
  {
    readonly preparePure: (source: string) => PureInvoker
    readonly runCodeMode: RunCodeModeEffect
  }
>()("tavern/CodeSandbox") {}

export const CapabilityName = Schema.Literals([
  "world",
  "prompt",
  "lookup",
  "narrate",
  "polish",
  "record",
  "theater",
  "dream",
  "divert",
])
export type CapabilityName = typeof CapabilityName.Type

/** A capability's failure as an outside caller reads it: which capability, why, and the provider's fault when a model
 *  call failed. */
export class CapabilityError extends Schema.TaggedError<CapabilityError>()("tavern/CapabilityError", {
  capability: CapabilityName,
  code: Schema.Literals([
    "model-fault",
    "no-model",
    "rejected",
    "sandbox-fault",
    "policy-conflict",
    "missing-established-facts",
    // a tavern called over the wire could not be reached, or what answered was no tavern (the SDK's remote)
    "unreachable",
  ]),
  message: Schema.String,
  fault: Schema.optionalKey(Schema.Unknown),
}) {}

/** A capability's failure as its outside caller reads it. */
export const asCapabilityError =
  (capability: CapabilityName) =>
  (e: ModelFailure | Rejected | CapabilityError): CapabilityError => {
    if (e instanceof CapabilityError) return e
    if (e instanceof Rejected) return new CapabilityError({ capability, code: "rejected", message: e.message })
    const fault = readFault(e)
    return new CapabilityError({
      capability,
      code: e instanceof ModelError ? "model-fault" : "no-model",
      message: e.message,
      fault,
    })
  }

type Codec = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

/** The capability a door belongs to: its name's first segment (`world/act` is the world's). */
export const capabilityOf = (name: string): CapabilityName => name.split("/")[0] as CapabilityName

/** A capability's door: its name on the wire (`POST /capabilities/<name>`) and on the command line (`tavern capability
 *  <name>`), one line for `--list`, its input and output schemas, and the capability itself, its failures read once
 *  as a `CapabilityError`. One that `streams` sends its prose as it is written (`delta` frames before the output).
 *  The input's schema reads JSON; `run` takes the same call with compiled handles where the capability does. */
export interface Door<Name extends string = string, In extends Codec = Codec, I = In["Type"], O = unknown, R = never> {
  readonly name: Name
  readonly about: string
  readonly input: In
  readonly output: Schema.Top
  readonly run: (input: I) => Effect.Effect<O, CapabilityError, R>
  readonly streams?: true
}

/** Any door, as a table of them is read (its `run` called only with what its own `input` decoded). */
export type AnyDoor = Door<string, Codec, never, unknown, ModelRouter>

/** A door. Each call is marked `@__PURE__`: making a door runs nothing, so a bundle that opens no door of a capability
 *  (the prompt compiler, which reads only the documents) drops the capability's execution with it. */
export const door = <
  const Name extends string,
  In extends Codec,
  I,
  O,
  E extends ModelFailure | Rejected | CapabilityError,
  R = never,
  const S extends { readonly streams?: true } = Record<never, never>,
>(
  // what the schema decodes is a call `run` takes
  d: Omit<Door<Name, In, I, O, R>, "run"> &
    S & { readonly run: (input: I) => Effect.Effect<O, E, R> } & (In["Type"] extends I
      ? unknown
      : { readonly "the input schema decodes what run cannot take": never }),
): Door<Name, In, I, O, R> & S => ({
  ...d,
  run: (input) =>
    Effect.suspend(() => d.run(input)).pipe(
      Effect.mapError(asCapabilityError(capabilityOf(d.name))),
      Effect.catchCause((cause) => {
        const squashed = Cause.squash(cause)
        return squashed instanceof Rejected || squashed instanceof CapabilityError
          ? Effect.fail(asCapabilityError(capabilityOf(d.name))(squashed))
          : Effect.failCause(cause)
      }),
    ),
})

type CapabilityCode = CapabilityError["code"]

/** Run a synchronous computation, wrapping any thrown error as a `CapabilityError`. */
export const tryCapability = <A>(
  capability: CapabilityName,
  code: CapabilityCode | ((e: unknown) => CapabilityCode),
  fn: () => A,
): Effect.Effect<A, CapabilityError> =>
  Effect.try({
    try: fn,
    catch: (e) =>
      new CapabilityError({
        capability,
        code: typeof code === "function" ? code(e) : code,
        message: e instanceof Error ? e.message : String(e),
      }),
  })

/** The card's code compiled in the sandbox the caller provides; refused when there is none. */
export const sandboxedLogic = (capability: CapabilityName, source: string) =>
  Effect.gen(function* () {
    const sandbox = yield* Effect.serviceOption(CodeSandbox)
    if (Option.isNone(sandbox))
      return yield* new CapabilityError({
        capability,
        code: "sandbox-fault",
        message: "the card's code runs in a code sandbox; none was provided",
      })
    return yield* tryCapability(capability, "sandbox-fault", () => compileCardLogic(source, sandbox.value.preparePure))
  })

/** Plain JSON objects omit `undefined`-valued keys over HTTP (`JSON.stringify`); drop them at in-process decode boundaries
 *  too so optional properties passed as `foo: maybeValue` behave identically on both faces while arrays and handles stand. */
export const stripUndefined = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(stripUndefined) as T
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto === Object.prototype || proto === null)
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [k, stripUndefined(v)]),
      ) as T
  }
  return value
}
