import type { ResolvedAgent } from "../agents/resolve.ts"
import type { ResolvedAgents } from "../story-agents.ts"
// What every capability runs against, and nothing else: the run's stop signal, where its calls report, the models it
// may ask, and the sandbox that runs card code. A capability called alone needs none of the references (each has a
// default) and only the services its work uses: a pure one (PromptCompiler, WorldEngine) needs none at all.
// provider modules by path: its barrel carries developer-machine helpers (dev.ts) no browser may load
import type { LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { CallOptions, Model } from "@effect-tavern/provider/src/call.ts"
import { ModelError } from "@effect-tavern/provider/src/fault.ts"
import type { BoundDecision, Question } from "@effect-tavern/provider/src/decide.ts"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { readFault } from "@effect-tavern/provider/src/fault.ts"
import { NoModel, type ConnectionError } from "@effect-tavern/provider/src/connection-errors.ts"
import { Context, Effect, Option, Schema } from "effect"
import type { Line } from "../decision.ts"
import type { ExternalEvidence } from "../external-evidence.ts"
import type { Hat } from "../fragment.ts"
import type { AgentStageOptions } from "../pipeline/agent-call.ts"
import type { callsFor, Decided } from "../pipeline/calls.ts"
import type { PromptDocument } from "./prompt.ts"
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

/** The outside tools a run's lookup may call, and what they answered so far, each under the `ref` its commit picks by. */
export type ExternalToolSet = {
  readonly lookup?: Readonly<Record<string, LoopTool>>
  readonly results?: ReadonlyMap<string, ExternalEvidence>
}
export const ExternalStageToolsRef = Context.Reference<ExternalToolSet>("tavern/ExternalStageTools", {
  defaultValue: () => Object.freeze({}),
})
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
/** What a call reports of what it asked: the role that asked and its work, the theater product it generates, the products
 *  asked, what ran it; `task` an off-stage job this runtime runs by name (the log keeps any). */
export type CallAbout = Pick<Extract<Event, { kind: "call" }>, "agent" | "product" | "asks" | "mode"> & {
  readonly task?: "dream" | "media"
}
type ObjectSchema = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

/** The models a capability may ask and how each call is made and reported (pipeline/calls.ts, bound to the run's
 *  `TraceSinkRef` and `TurnSignalRef`). capabilities/router.ts makes one: over a story's calls, or over models a
 *  caller hands in. */
export class ModelRouter extends Context.Service<
  ModelRouter,
  {
    readonly agents?: () => ResolvedAgents
    readonly cardId?: string
    /** The role and work `about` names select the binding. The slot remains the provider's call name. `role`: the role
     *  itself, when the call brought it or settings for it, which no roster holds. */
    readonly modelFor: (
      slot: ModelRouteSlot,
      about?: CallAbout,
      role?: ResolvedAgent,
    ) => Effect.Effect<Model, NoModel | ConnectionError>
    /** The decision model a slot's pre-checks run on, when one is bound. */
    readonly decision: (slot: ModelRouteSlot) => Effect.Effect<BoundDecision | undefined, ModelFailure>
    readonly hasDecision: () => boolean
    /** A role's hat by id. */
    readonly hat: (id: string) => Hat | undefined
    /** A structured answer from the slot's model, announced before and reported after. */
    readonly object: <S extends ObjectSchema>(
      slot: ModelRouteSlot,
      schema: S,
      messages: (model: Model) => PromptDocument,
      about?: CallAbout & {
        readonly resolved?: Model
        /** What the work's budget says of one request. */
        readonly call?: Pick<CallOptions, "timeout" | "maxOutputTokens">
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
      read: (answers: Readonly<Record<string, unknown>>) => {
        lines: Line[]
        value?: V
        delivered?: string[]
        fallback?: string[]
      },
      options?: {
        readonly agent?: CallAbout["agent"]
        readonly decided?: Decided
        readonly onUnsettled?: "escalate" | "skip"
        readonly onError?: (info: { readonly blocked: boolean; readonly error: string }) => void
        readonly exposure?: "full" | "slice"
      },
    ) => Effect.Effect<V | undefined, ModelError>
    /** An AgentCore run on the slot's model. */
    readonly native: (
      slot: ModelRouteSlot,
      messages: (model: Model) => PromptDocument,
      options: AgentStageOptions,
      about?: Parameters<Calls["native"]>[4],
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

/** The capability an operation belongs to: its name's first segment (catalog/op.ts). */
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
  "agent",
  "docs",
  "cards",
  "attachments",
  "diagnostics",
  "config",
  "receipts",
  // the doors a surface opens over the catalog itself (catalog/codemode.ts)
  "catalog",
  "code",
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
    "protocol-conflict",
    "missing-established-facts",
    // a tavern called over the wire could not be reached, or what answered was no tavern (the SDK's remote)
    "unreachable",
    // the caller's scope refused the call, or the person asked declined it (catalog/authorize.ts)
    "denied",
    // what the operation reads is not here: no incident bound, no port lent by this host
    "unavailable",
    // what a write names moved under it: a revision read before another write, a receipt whose target changed since
    "conflict",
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
    if (e instanceof NoModel)
      return new CapabilityError({
        capability,
        code: "no-model",
        message: e.message,
        fault: {
          code: e.code,
          message: e.message,
          ...(e.agent !== undefined && { agent: e.agent }),
          ...(e.work !== undefined && { work: e.work }),
        },
      })
    const fault = readFault(e)
    return new CapabilityError({
      capability,
      code: fault.code === "protocol-conflict" ? fault.code : e instanceof ModelError ? "model-fault" : "no-model",
      message: e.message,
      fault,
    })
  }

/** A catalog operation's name: its capability, alone or followed by dotted segments (`world.act` is the world's). A
 *  new namespace is one more `CapabilityName`, so a failure always names a capability the wire's error knows. */
export type OpPath = CapabilityName | `${CapabilityName}.${string}`

/** The capability an operation belongs to: its name's first segment. */
export const capabilityOf = (name: string): CapabilityName => name.split(".")[0] as CapabilityName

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
