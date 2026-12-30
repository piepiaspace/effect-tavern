// One role's work run alone: the document of agent-prompt.ts sent to the model the role runs on, and ended the way its
// contract says, with prose, words, a JSON answer or a decision. In process a call may also hand in what no wire
// carries: tools of its own, a check of the answer, a mailbox into the loop, and a listener. Any of the first and third
// make the work a loop, whose large tool results are kept apart and read a page at a time.
import { Fault, ModelError, readFault, Usage } from "@effect-tavern/provider/src/fault.ts"
import type { Question as DecisionQuestion } from "@effect-tavern/provider/src/decide.ts"
import type { LoopStep } from "@effect-tavern/provider/src/tool-events.ts"
import type { LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { Effect, Schema } from "effect"
import { PAGE_BYTES, type AgentEvent, type AgentMailbox } from "../agent-core/index.ts"
import { loopBudget, openHandle, resolveWork, type Check, type ReadonlyEvidence } from "../agents/index.ts"
import { READ_OUTPUT } from "../agent-core/tool-output.ts"
import { defineOp, type OpContext } from "../catalog/op.ts"
import { textOf as proseOf } from "../journal.ts"
import { plusUsage, type LoopHold } from "../pipeline/agent-call.ts"
import { NO_USAGE } from "../pipeline/calls.ts"
import { ExecutionMode, type ExecutableStage } from "../plan.ts"
import { Rejected, toRejected } from "../rejected.ts"
import type { Call } from "../session.ts"
import { runCommittedAgentStage } from "../stage-execution.ts"
import { stageTools } from "../stage-tools/index.ts"
import { compileJsonSchema } from "../state-schema.ts"
import { isStoryWork, phaseOfWork, roleInvocation } from "../story-agents.ts"
import type { MessageTrace, OmittedItem } from "../trace.ts"
import { openRole, ROLE_SURFACES, roleDocument, roleFields, viewOf } from "./agent-prompt.ts"
import {
  CapabilityError,
  ModelRouter,
  TraceSinkRef,
  type CapabilityTraceEvent,
  type ModelFailure,
  type ModelRouteSlot,
} from "./env.ts"
import { workFacts, type CompiledWork } from "./prompt.ts"
import { DELIVER_TOOL, deliverProse, writeProse, type Written, type Writing } from "./prose.ts"

const optional = Schema.optionalKey

const DecisionAsked = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("boolean"),
      instructions: Schema.String,
      criteria: optional(Schema.Struct({ true: optional(Schema.String), false: optional(Schema.String) })),
    }),
    Schema.Struct({
      type: Schema.Literal("choice"),
      instructions: Schema.String,
      criteria: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    }),
    Schema.Struct({
      type: Schema.Literal("score"),
      instructions: Schema.String,
      criteria: Schema.TupleWithRest(Schema.Tuple([Schema.String, Schema.String]), [Schema.String]),
    }),
  ]))()

export const AgentRunInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...roleFields,
    /** The shape of a `json` work's answer: a JSON Schema of an object. */
    outputSchema: optional(Schema.Record(Schema.String, Schema.Json)),
    /** What a `decision` work decides: the text it reads, and its questions by name. */
    decide: optional(Schema.Struct({ state: Schema.String, questions: Schema.Record(Schema.String, DecisionAsked) })),
  }))()

/** What a loop tells of itself as it goes. A run alone keeps no checkpoint, so it is never suspended. */
export type RoleEvent = Exclude<AgentEvent, { readonly kind: "suspended" }>

/** What a call hands in compiled, in process alone. */
export interface AgentHandles<Accepted = unknown> {
  /** Tools the loop may call, by name. */
  readonly tools?: Readonly<Record<string, LoopTool>> | undefined
  /** A synchronous check of a `json` answer, and what it is taken as. In a loop a refusal goes back to the model as
   *  `invalid_commit`, to put right; in one request it fails the call. */
  readonly validate?: ((value: Schema.Json, evidence: ReadonlyEvidence) => Check<Accepted>) | undefined
  /** What is said to the loop while it runs. */
  readonly mailbox?: AgentMailbox | undefined
  /** The loop as it goes: its requests, tool calls and progress. */
  readonly onEvent?: ((event: RoleEvent) => void) | undefined
}
export type AgentRunCall<Accepted = unknown> = typeof AgentRunInput.Type & AgentHandles<Accepted>

/** The request a run opened with, as it was sent. */
export interface SentPrompt {
  readonly messages: readonly Message[]
  readonly traces: readonly MessageTrace[]
  readonly omitted: readonly OmittedItem[]
  /** The delivery tool a Hat asked for, its description holding the document under a wrap (`wrap` says where). */
  readonly tool?: NonNullable<Call["tool"]>
  readonly wrap?: NonNullable<Call["wrap"]>
}

/** What a run took: how the role worked, the request it opened with, and what its requests used. */
export interface AgentRan extends CompiledWork {
  readonly agent: string
  readonly work: string
  readonly prompt: SentPrompt
  readonly usage: Usage
  /** The requests it made of a model. */
  readonly steps: number
}

/** Words that ended, were stopped, or were cut off upstream (`fault` says by what) with what had been written kept. */
export interface AgentWords {
  readonly kind: "prose" | "text"
  readonly text: string
  readonly status: "generated" | "stopped" | "truncated"
  readonly reasoning?: string
  readonly fault?: Fault
}
type Answered<Value> =
  | AgentWords
  | { readonly kind: "json"; readonly value: Value }
  | { readonly kind: "decision"; readonly answers: Readonly<Record<string, Schema.Json>> }
export type AgentRunOutput<Value = Schema.Json> = Answered<Value> & AgentRan

const ran = /* @__PURE__ */ (() => ({
  agent: Schema.String,
  work: Schema.String,
  execution: ExecutionMode,
  capabilities: Schema.Array(Schema.String),
  effort: optional(Schema.String),
  prompt: Schema.Struct({
    messages: Schema.Array(Schema.Json),
    traces: Schema.Array(Schema.Json),
    omitted: Schema.Array(Schema.Json),
    tool: optional(Schema.Json),
    wrap: optional(Schema.Json),
  }),
  usage: Usage,
  steps: Schema.Int,
}))()

export const AgentRunOutput = /* @__PURE__ */ (() =>
  Schema.Union([
    Schema.Struct({
      kind: Schema.Literals(["prose", "text"]),
      text: Schema.String,
      status: Schema.Literals(["generated", "stopped", "truncated"]),
      reasoning: optional(Schema.String),
      fault: optional(Fault),
      ...ran,
    }),
    Schema.Struct({ kind: Schema.Literal("json"), value: Schema.Json, ...ran }),
    Schema.Struct({ kind: Schema.Literal("decision"), answers: Schema.Record(Schema.String, Schema.Json), ...ran }),
  ]))()

/** What a run's calls report, summed as they land: every way a work ends reports its requests the same way. */
const tally = () => {
  let first: Call | undefined
  let last: Call | undefined
  let usage: Usage = NO_USAGE
  let steps = 0
  return {
    heard: (e: CapabilityTraceEvent) => {
      if (e.kind !== "call") return
      first ??= e
      last = e
      usage = plusUsage(usage, e.usage)
      steps += e.execution === "agent" ? (e.out as { trace: readonly LoopStep[] }).trace.length : 1
    },
    fault: () => last?.fault,
    ran: (): Pick<AgentRan, "prompt" | "usage" | "steps"> => {
      const messages = first?.msgs ?? []
      return {
        prompt: {
          messages,
          // a loop's call also traces what its later requests added
          traces: (first?.trace ?? []).filter((t) => t.index < messages.length),
          omitted: first?.omitted ?? [],
          ...(first?.tool && { tool: first.tool }),
          ...(first?.wrap && { wrap: first.wrap }),
        },
        usage,
        steps,
      }
    },
  }
}

const wordsOf = (kind: AgentWords["kind"], written: Written): AgentWords => {
  if (written.kind === "none") return { kind, text: "", status: "stopped" }
  const reasoning = written.parts.flatMap((p) => (p.type === "reasoning" ? [p.text] : [])).join("")
  return {
    kind,
    text: proseOf(written.parts),
    status: written.proseStatus,
    ...(reasoning && { reasoning }),
    ...(written.fault && { fault: written.fault }),
  }
}

/** The tools a loop ends or pages with, which no tool of the call's may stand in for. */
const OWN_TOOLS: ReadonlySet<string> = new Set(["commit", DELIVER_TOOL, READ_OUTPUT])

/** What a loop outside any story runs under: the steps its work declares (or a stage's, where it declares none), and a
 *  page of each large result at a time. What it may spend is the work's to say. */
const LOOP = {
  maxToolResultBytes: PAGE_BYTES,
  maxStepInputTokens: undefined,
  maxTotalInputTokens: undefined,
  maxTotalOutputTokens: undefined,
}

/** Words at the end of a loop with no delivery tool: the last request's text is the answer, streamed as each writes. */
const converse = (
  { slot, invocation, about, document, resolved }: Writing,
  tools: Readonly<Record<string, LoopTool>>,
  loop: LoopHold,
) =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const { emit } = yield* TraceSinkRef
    const context = yield* Effect.context<never>()
    let text = ""
    const onEvent = (event: AgentEvent) => {
      if (event.kind === "step-start") text = ""
      if (event.kind === "text" && event.text) {
        text += event.text
        const part = { type: "text-delta" as const, id: `step-${event.step}`, text: event.text }
        Effect.runSyncWith(context)(emit({ kind: "delta", part }))
      }
      loop.onEvent?.(event)
    }
    const run = yield* Effect.result(
      invocation.run(
        router.native(
          slot,
          () => document,
          {
            tools,
            completion: { kind: "text" },
            budget: loopBudget(invocation.contract, LOOP),
            call: { name: slot },
            mailbox: loop.mailbox,
            onEvent,
          },
          { ...about, resolved },
        ),
      ),
    )
    const cut = (fault?: Fault): AgentWords => ({ kind: "text", text, status: "truncated", ...(fault && { fault }) })
    if (run._tag === "Failure") return text.trim() ? cut(readFault(run.failure)) : yield* Effect.fail(run.failure)
    const outcome = run.success
    if (outcome.status === "completed" || outcome.status === "stopped")
      return { kind: "text", text, status: outcome.status === "completed" ? "generated" : "stopped" } as const
    if (text.trim()) return cut()
    const why = outcome.status === "budget_exhausted" ? outcome.reason : outcome.status
    return yield* new ModelError({ cause: outcome, message: `${about.agent.work} agent gave no answer (${why})` })
  })

/** Which stage's readers a work's packs open as. A work of no stage gets the widest set, the narrator's. */
const readersOf = (work: string): ExecutableStage => {
  if (work === "product") return "theater"
  return work === "lookup" || work === "polish" || work === "record" || work === "dream" ? work : "narrate"
}

const slotOf = (work: string): ModelRouteSlot => (isStoryWork(work) ? phaseOfWork(work) : "direct")

export const runRole = <Accepted = Schema.Json>(
  call: AgentRunCall<Accepted>,
  { ports }: Pick<OpContext, "ports">,
): Effect.Effect<AgentRunOutput<Accepted>, ModelFailure | Rejected | CapabilityError, ModelRouter> =>
  Effect.gen(function* () {
    const router = yield* ModelRouter
    const sink = yield* TraceSinkRef
    const { work, outputSchema, decide, validate, mailbox } = call
    const onEvent = (event: AgentEvent) => {
      if (event.kind !== "suspended") call.onEvent?.(event)
    }
    const own = call.tools ?? {}
    const equipped = Object.keys(own).length > 0
    const attempt = <A>(read: () => A) => Effect.try({ try: read, catch: toRejected })
    const { opened, contract, answer } = yield* attempt(() => {
      const opened = openRole(call, router, ports.pages, equipped)
      const { contract } = resolveWork(opened.role, work)
      const { completion } = contract
      const { kind } = completion
      const refuse = (why: string): never => {
        throw new Rejected({ message: `${opened.role.definition.name}'s ${work} ${why}` })
      }
      if ((kind === "json") !== !!outputSchema)
        refuse(
          kind === "json"
            ? "answers in JSON: say its shape in outputSchema"
            : `ends in ${kind}: it takes no outputSchema`,
        )
      if ((kind === "decision") !== !!decide)
        refuse(kind === "decision" ? "decides: say on what in decide" : `ends in ${kind}: it takes no decide`)
      if (validate && kind !== "json") refuse(`ends in ${kind}: only a JSON answer is validated`)
      if (equipped || mailbox) {
        if (kind === "decision" || (kind === "text" && !completion.tools))
          refuse("is one request: it takes no tools or mailbox")
        if (call.execution === "direct") refuse("was asked for in one request: tools and a mailbox need the loop")
      }
      for (const name of Object.keys(own)) if (OWN_TOOLS.has(name)) refuse(`has a tool named "${name}" of its own`)
      if (outputSchema && outputSchema["type"] !== "object")
        refuse('answers an object: outputSchema opens with type "object"')
      return { opened, contract, answer: outputSchema && compileJsonSchema(outputSchema) }
    })
    const { role } = opened
    const calls = tally()
    const listening = {
      ...sink,
      emit: (e: CapabilityTraceEvent) => {
        calls.heard(e)
        return sink.emit(e)
      },
    }
    const agent = { id: role.definition.id, work }

    if (decide) {
      if (!router.hasDecision())
        return yield* new CapabilityError({
          capability: "agent",
          code: "no-model",
          message: `${role.definition.name}'s ${work} asks a decision model, and none is given`,
        })
      const invocation = openHandle(role, opened.grants).prepare(work, opened.question)
      let why = "it answered nothing"
      const answers = yield* invocation
        .run(
          router.decide(
            "direct",
            decide.state,
            decide.questions as Record<string, DecisionQuestion>,
            (given) => ({ lines: [], value: given as Readonly<Record<string, Schema.Json>> }),
            { agent, onError: ({ error }) => void (why = error) },
          ),
        )
        .pipe(Effect.provideService(TraceSinkRef, listening))
      if (!answers) {
        const fault = calls.fault()
        return yield* new ModelError({
          message: `${work} decision failed: ${why}`,
          cause: why,
          ...(fault && { fault }),
        })
      }
      return { kind: "decision", answers, agent: agent.id, work, ...workFacts(invocation), ...calls.ran() }
    }

    const slot = slotOf(work)
    const model = yield* router.modelFor(slot, { agent }, role)
    const execution = call.execution ?? (equipped || mailbox ? "agent" : undefined)
    const prepared = yield* attempt(() => {
      const work_ = roleInvocation(
        role,
        work,
        model,
        { ...opened.question, ...(execution && { execution }) },
        opened.grants,
      )
      const { invocation, resolved } = work_
      const readers =
        invocation.execution === "agent"
          ? stageTools(readersOf(work), viewOf(call, role), invocation.capabilities, invocation.evidence)
          : {}
      const taken = Object.keys(own).find((name) => Object.hasOwn(readers, name))
      if (taken)
        throw new Rejected({ message: `${role.definition.name}'s ${work} has a tool named "${taken}" of its own` })
      return { ...work_, tools: { ...readers, ...own }, document: roleDocument(call, role, invocation, resolved) }
    })
    const { invocation, resolved, about, tools, document } = prepared
    const writing: Writing = { slot, invocation, resolved, about, document }
    const loop = { mailbox, onEvent }
    const looped = invocation.execution === "agent"

    const end = Effect.gen(function* (): Effect.gen.Return<Answered<Accepted>, ModelFailure, ModelRouter> {
      const { kind } = contract.completion
      if (answer) {
        const check = (value: unknown): Check<Accepted> =>
          validate
            ? validate(value as Schema.Json, invocation.evidence.snapshot())
            : { ok: true, value: value as Accepted }
        if (looped)
          return {
            kind: "json",
            value: yield* runCommittedAgentStage({
              slot,
              invocation,
              messages: () => document,
              tools,
              commitSchema: answer as Schema.Codec<unknown>,
              validateCommit: check,
              defaults: LOOP,
              about,
              loop,
            }),
          }
        let accepted: { readonly value: Accepted } | undefined
        yield* invocation.run(
          router.object(slot, answer as Schema.Codec<unknown>, () => document, {
            ...about,
            validate: (value) => {
              const checked = check(value)
              if (!checked.ok) throw new Error(checked.message)
              accepted = checked
            },
          }),
        )
        return { kind: "json", value: accepted!.value }
      }
      if (kind === "text" && looped) return yield* converse(writing, tools, loop)
      yield* listening.emit({ kind: "stage", phase: slot })
      const written = looped
        ? yield* deliverProse(writing, { tools, defaults: { ...LOOP, maxSteps: 8 }, loop })
        : yield* writeProse(writing)
      return wordsOf(kind === "text" ? "text" : "prose", written)
    })
    const ended = yield* Effect.provideService(end, TraceSinkRef, listening)
    return { ...ended, agent: agent.id, work, ...workFacts(invocation), ...calls.ran() }
  })

export const agentRunOp = /* @__PURE__ */ defineOp({
  name: "agent.run",
  title: "Run a role",
  description:
    "Run one work of one role, a built-in one, a card's or one defined in the call, on materials given by slot. Streams its words and ends in prose, text, JSON or a decision, with the prompt it sent.",
  input: AgentRunInput,
  output: AgentRunOutput,
  effects: { spendsModel: true },
  tier: "deferred",
  surfaces: ROLE_SURFACES,
  streams: true,
  run: (call: AgentRunCall, ctx) => runRole<unknown>(call, ctx),
})
