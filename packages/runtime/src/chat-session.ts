// Free chat's runtime (#352): one conversation, its log of `ChatTurn`s and its Run settings, run by the protocol in
// chat-protocol.ts. A chat is naked by default: the main model unless the conversation names one, no system message
// unless the player wrote one, no persona, pack, card, policy or RP pipeline, no hat unless one is chosen, no tools
// unless it enables a group, no window but a ceiling the conversation set, no dream, motifs or polish, and a sampling
// knob nobody set is never sent. Nothing here builds a ContextEngine, a WorldEngine or an ExecutionPlan.
// A run refuses what cannot go before anything is written (no model, a broken connection, a missing hat, a protocol
// conflict: provider protocol.ts), freezes its `ChatRunSnapshot` (what the request actually ran with, resolved) onto a
// node written `pending` before any model is asked, and settles that node on every way out: `generated`, `truncated`
// (the upstream cut it for length or a filter, or it used every step it may take; what it wrote stays), `stopped` (the
// player's Stop; what it wrote stays), `failed` (the error passes through as the upstream said it). The model is the
// provider's tool loop (tool-loop.ts), whose events the session passes on under the node and folds with the one pure
// reducer (chat-fold.ts) into the turn in flight and, settled, the node's steps; each step's request is filed as a call
// of the node (the Inspector's), each step's settled tool calls written onto the node before the next step is asked.
// The run is a plain `(command, signal) => Stream` beside a pure reducer, so the run gate (one run per conversation,
// late attach, stop, questions) holds it as it holds a story's turn.
import type { LibraryChanged } from "./outside.ts"
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { Exchange, OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { ModelError, readFault, type Fault } from "@effect-tavern/provider/src/fault.ts"
import { checkProtocolCompatibility, ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import type { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import type { ToolLoopError, ToolLoopEvent, ToolLoopOutcome } from "@effect-tavern/provider/src/tool-events.ts"
import { runToolLoop } from "@effect-tavern/provider/src/tool-loop.ts"
import { Cause, Effect, Exit, Queue, Stream, type Schema } from "effect"
import {
  chatTurnProse,
  type ChatInput,
  type ChatModelPair,
  type ChatSettingsPatch,
  type ChatTurn,
  type ChatTurnStatus,
} from "./chat.ts"
import { chatRunStart, foldChatRun, settleSteps } from "./chat-fold.ts"
import {
  chatCommandAt,
  chatFailure,
  decodeChatCommand,
  type ChatCommand,
  type ChatInherited,
  type ChatRunView,
  type ChatStreamEvent,
  type ChatTimeline,
} from "./chat-protocol.ts"
import { chatCallOptions, chatRequest, inheritedOf, runSnapshot, userText } from "./chat-request.ts"
import { hatProtocol } from "./hat-messages.ts"
import { createChatStore, type ChatFiled, type ChatStore } from "./chat-store.ts"
import {
  CHAT_MAX_STEPS,
  chatOps,
  chatResult,
  chatToolNames,
  chatTools,
  toolFact,
  type ChatCatalog,
  type ChatSignal,
} from "./chat-tools.ts"
import type { Hat } from "./fragment.ts"
import type { NodeId } from "./ids.ts"
import * as Log from "./log.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision, revisionClock, type Revision, type RevisionClock, type StaleRevision } from "./revision.ts"
import type { ChatCall } from "./session.ts"
import type { ObjectId } from "./storage.ts"

/** The models a chat runs on: the conversation's pair, or the main model when it names none (with the pair that is,
 *  for the snapshot). Throws `NoModel` or `ConnectionError`. A connection's routing hat is never the chat's. */
export interface ChatModels {
  readonly resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
  ) => { readonly pair: ChatModelPair; readonly model: Model }
}

/** What a chat command's stream can fail with. */
export type ChatError =
  | ModelError
  | Rejected
  | ConnectionError
  | NoModel
  | ProtocolConflict
  | StaleRevision
  | ToolLoopError
/** What a command's stream says: the reader's events, and the logbook's (each HTTP exchange as it happens, each
 *  model request filed with the node, `phase: "chat"`). */
export type ChatEvent =
  | ChatStreamEvent
  | LibraryChanged
  | {
      readonly kind: "exchange"
      readonly node?: NodeId
      readonly attempt: number
      readonly model: string
      readonly exchange: Exchange
    }
  | ChatCall
type SessionSignal = ChatSignal & { readonly aborted?: () => boolean }
type RunCommand = Extract<ChatCommand, { kind: "send" | "retry" | "edit" }>
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/** A run nobody attends: no Stop comes, and a question is answered none. */
const unattended: ChatSignal = { stopped: () => false, onStop: Effect.never, ask: () => Effect.succeedNone }

/** A failed or cut turn's fault as the node keeps it: no stack. */
const kept = ({ stack: _stack, ...f }: Fault): Fault => f
/** Whether a turn holds anything the model or the player wrote. */
const wrote = (t: ChatTurn) =>
  !!chatTurnProse(t).trim() || t.steps.some((s) => s.parts.some((p) => p.type === "tool-call"))

export const makeChatSession = ({
  store = createChatStore(),
  models,
  hat: hatOf = () => undefined,
  catalog,
  revision: clock = revisionClock(),
}: {
  /** The log, the blobs, the settings and the grant; none: a chat in memory. */
  store?: ChatStore
  models: ChatModels
  /** A hat of the player's by id, read per request (the library's `/hats`). */
  hat?: (id: string) => Hat | undefined
  /** The operations a conversation's settings may enable, and what they run against; none: no tools. */
  catalog?: ChatCatalog
  revision?: RevisionClock
}) => {
  const inner = Log.hold<ChatTurn, ChatFiled>(store)
  let settings = store.settings.read()
  /** A write committed, as the change a reader receives; the revision moves when a reader could see it move. */
  const commit = (written: Log.Written<ChatTurn>, meta?: ChatFiled): Extract<ChatStreamEvent, { kind: "change" }> => {
    const head = inner.log.head
    const c = inner.commit(written, meta)
    const moved = !!c.node || !!c.nodes?.length || !!c.dropped?.length || c.head !== head
    return {
      kind: "change",
      ...(c.node && { node: c.node }),
      ...(c.dropped?.length && { dropped: c.dropped }),
      head: c.head,
      revision: moved ? clock.tick() : clock.now(),
    }
  }
  // A node still pending belongs to a run that died with its process (one holder at a time): it failed, what it wrote
  // standing. One write, before any command reads the log.
  const orphans = [...inner.log.nodes.values()].filter((t) => t.status === "pending")
  if (orphans.length) {
    const swept: Log.Change<ChatTurn> = {
      nodes: orphans.map((t) => ({ ...t, status: "failed" as const })),
      head: inner.log.head,
    }
    inner.commit([Log.apply(inner.log, swept), swept])
  }
  const get = (id: NodeId) => {
    const t = inner.log.nodes.get(id)
    if (!t) throw new Rejected({ message: `no node ${id}` })
    return t
  }
  /** A failed turn with nothing written and nothing after it: asked again, it is asked in place. */
  const again = (t: ChatTurn) => t.status === "failed" && !wrote(t) && !Log.children(inner.log, t.id).length

  /** The turn a run command asks for, refused before anything is written when it cannot go: no line, a parent still
   *  running, no model, a broken connection, a missing hat, a protocol conflict. */
  const prepare = (command: RunCommand, onExchange: OnExchange) => {
    const base = command.kind === "send" ? undefined : get(command.node)
    const parent = base
      ? base.parent
      : command.kind === "send" && command.parent !== undefined
        ? command.parent
        : inner.log.head
    const input: ChatInput = command.kind === "retry" ? base!.input : (command as { input: ChatInput }).input
    if (!userText(input)) throw new Rejected({ message: "a turn needs a line" })
    if (parent !== null && get(parent).status === "pending")
      throw new Rejected({ message: `node ${parent}: its own turn is still running` })
    const { pair, model } = models.resolve(settings.model ?? undefined, onExchange)
    const s = model.chatSampling ? { ...settings, sampling: { ...model.chatSampling, ...settings.sampling } } : settings
    const hat = s.hat ? hatOf(s.hat) : undefined
    if (s.hat && !hat) throw new Rejected({ message: `no hat ${s.hat}` })
    const grant = store.grant()
    const ops = chatOps(catalog, s, grant)
    const names = chatToolNames(ops)
    const conflicts = checkProtocolCompatibility(model, hatProtocol(hat), names, {
      effort: s.effort,
      sampling: s.sampling,
    })
    if (conflicts.length) throw new ProtocolConflict({ conflicts })
    const blobs = new Map<ObjectId, string>()
    const run = runSnapshot(s, pair, model, hat, names, blobs)
    const request = chatRequest({
      path: Log.chain(inner.log, parent),
      input,
      systemPrompt: s.systemPrompt,
      hat,
      reasoningBack: model.reasoningBack,
      ceiling: s.window?.ceiling ?? null,
    })
    const inPlace = command.kind === "retry" && again(base!)
    const sibling = inPlace ? base!.sibling : base && (command.kind === "edit" ? "edit" : "retry")
    const node: ChatTurn = {
      id: inPlace ? base!.id : inner.log.next,
      parent,
      input,
      status: "pending",
      ...(sibling && { sibling }),
      run,
      steps: [],
    }
    return { node, inPlace, model, ops, grant, request, options: chatCallOptions(s, hat), blobs }
  }

  /** A run: the turn prepared, its node written pending (nothing once the run was stopped first), the tool loop run
   *  over it, the node settled however the run ends. */
  const run = (
    command: RunCommand,
    signal: SessionSignal,
    emit: (e: ChatEvent) => void,
  ): Effect.Effect<void, ChatError> =>
    Effect.gen(function* () {
      const at: { node?: NodeId } = {}
      let serial = 0
      const onExchange: OnExchange = (exchange, model) => {
        if (exchange.kind === "request") serial++
        emit({ kind: "exchange", ...(at.node !== undefined && { node: at.node }), attempt: serial, model, exchange })
      }
      const p = yield* Effect.try({ try: () => prepare(command, onExchange), catch: (e) => e as ChatError })
      const calls: ChatCall[] = []
      const { blobs } = p
      /** A write of the run's node, with the calls and the kept texts gathered since the last one. */
      const file = (written: Log.Written<ChatTurn>) => {
        const meta: ChatFiled | undefined =
          calls.length || blobs.size
            ? { node: written[1].node!.id, calls: calls.splice(0), ...(blobs.size && { bodies: new Map(blobs) }) }
            : undefined
        blobs.clear()
        return commit(written, meta)
      }
      let view: ChatRunView = chatRunStart
      const say = (e: ChatStreamEvent) => {
        view = foldChatRun(view, e)
        emit(e)
      }
      // the write reads the Stop in the same step: a run stopped before it writes nothing
      const pending = yield* Effect.uninterruptible(
        Effect.sync(() => {
          if (signal.stopped()) return undefined
          say(file(p.inPlace ? Log.replace(inner.log, p.node) : Log.add(inner.log, p.node)))
          return p.node
        }),
      )
      if (!pending) return
      const id = (at.node = pending.id)
      const sdk = p.model.model
      const model = typeof sdk === "string" ? sdk : sdk.modelId
      /** The step whose request is in flight, and the last request's finish. */
      let open: { step: number; at: number } | undefined
      let finish: { reason: string; raw?: string } | undefined
      let outcome: ToolLoopOutcome | undefined
      const call = (rest: Partial<ChatCall> & Pick<ChatCall, "step" | "at">): ChatCall => ({
        kind: "call",
        phase: "chat",
        msgs: [],
        out: undefined,
        usage: NO_USAGE,
        ms: Date.now() - rest.at,
        ...(model && { model }),
        ...(rest.step === 0 && { window: p.request.window }),
        ...rest,
      })
      const now = (): ChatTurn => ({ ...pending, steps: settleSteps(view.turn?.steps ?? []) })
      const onLoop = (e: ToolLoopEvent) => {
        if (signal.aborted?.()) return
        switch (e.kind) {
          case "step-start":
            // the step before ended with its tools settled: what it did is kept before the next is asked
            if (e.step > 0 && now().steps.some((s) => s.parts.some((q) => q.type === "tool-call")))
              say(file(Log.replace(inner.log, now())))
            open = { step: e.step, at: Date.now() }
            return say({ kind: "step", node: id, step: e.step })
          case "text":
          case "tool-input":
            return say({ ...e, node: id })
          case "reasoning": {
            const { providerOptions, ...rest } = e
            return say({ ...rest, node: id, ...(providerOptions && { providerOptions: providerOptions as never }) })
          }
          case "tool-call":
            return say({ ...e, node: id, input: e.input as Schema.Json })
          case "step-end": {
            const { messages, response, usage, finishReason, rawFinishReason, ms } = e.call
            const filed = call({
              step: e.step,
              at: open?.at ?? Date.now(),
              msgs: messages,
              out: response,
              usage,
              ms,
              finishReason,
            })
            open = undefined
            finish = { reason: finishReason, ...(rawFinishReason && { raw: rawFinishReason }) }
            calls.push(filed)
            return emit(filed)
          }
          case "tool-start":
            return say({ kind: "tool-start", node: id, step: e.step, toolCallId: e.toolCallId })
          case "tool-end":
            return say({ kind: "tool-end", node: id, step: e.step, call: toolFact(e.trace) })
          case "done":
            outcome = e.outcome
        }
      }
      // Stop keeps partial output. Abort leaves recovery to the next open because the store may be gone.
      const settle = (status: ChatTurnStatus, o: { fault?: Fault; error?: ModelError } = {}) => {
        if (signal.aborted?.()) return
        if (open) {
          const partial = chatTurnProse(now()) || undefined
          const cut = call({
            step: open.step,
            at: open.at,
            out: o.error ? o.error.partial : partial ? { text: partial, status: "cancelled" } : { status: "cancelled" },
            ...(o.error?.usage && { usage: o.error.usage }),
            ...(o.error && { fault: readFault(o.error) }),
          })
          open = undefined
          calls.push(cut)
          emit(cut)
        }
        const change = file(Log.replace(inner.log, { ...now(), status, ...(o.fault && { fault: kept(o.fault) }) }))
        say(change)
      }
      const tools = yield* chatTools({
        catalog,
        ops: p.ops,
        changes: { announce: (changes) => Effect.sync(() => emit({ kind: "changed", changes })) },
        scope: () => settings.scope,
        grant: p.grant,
        signal,
        read: (hash) => blobs.get(hash) ?? store.readBlobs([hash]).get(hash),
      })
      const events = runToolLoop(p.model, p.request.messages, {
        tools,
        budget: { maxSteps: CHAT_MAX_STEPS, maxIdenticalToolSteps: 2 },
        call: p.options,
        stop: signal,
        rewriteResult: chatResult({ put: (hash, text) => void blobs.set(hash, text) }),
      })
      const exit = yield* Effect.exit(
        Stream.runForEach(events, (e) => Effect.sync(() => onLoop(e))).pipe(
          Effect.provideService(CallCadenceRef, "session"),
        ),
      )
      /** What an upstream that cut the reply short (for length, or a filter) said, kept on the node. */
      const cutOff = (): Fault => ({
        code: "upstream",
        status: 200,
        message: `output cut off upstream (finishReason: ${finish?.reason}${finish?.raw ? `, ${finish.raw}` : ""})`,
        ...(model && { model }),
      })
      if (Exit.isSuccess(exit)) {
        if (signal.stopped() || !outcome || outcome.status === "stopped") return settle("stopped")
        if (outcome.status === "completed") return settle("generated")
        if (outcome.status === "budget_exhausted" && outcome.reason === "output_tokens")
          return settle("truncated", { fault: cutOff() })
        // every step it may take, taken: it stands where it stopped, nothing upstream to quote
        return settle("truncated")
      }
      // a failure after a Stop is the Stop's
      if (signal.stopped()) return settle("stopped")
      const found = Cause.findErrorOption(exit.cause)
      if (found._tag === "None") {
        // A defective tool still ends this turn. An interrupted owner may already have lost its store.
        if (!Cause.hasInterruptsOnly(exit.cause)) settle("failed", { fault: readFault(Cause.squash(exit.cause)) })
        return yield* Effect.failCause(exit.cause)
      }
      const error = found.value.cause instanceof ModelError ? found.value.cause : undefined
      // a filter that cut the reply short keeps what it wrote: truncated
      if (error && finish?.reason === "content-filter") return settle("truncated", { fault: cutOff() })
      settle("failed", { fault: readFault(error ?? found.value), ...(error && { error }) })
      return yield* Effect.fail(error ?? found.value)
    })

  /** The writes that ask no model, at once. */
  const write = (command: Exclude<ChatCommand, RunCommand>): ChatStreamEvent => {
    switch (command.kind) {
      case "checkout":
        if (command.node !== null) get(command.node)
        return commit(Log.checkout(inner.log, command.node))
      case "drop":
        get(command.node)
        return commit(Log.drop(inner.log, command.node))
      case "supply": {
        const base = get(command.node)
        if (!command.text.trim()) throw new Rejected({ message: "a written reply needs text" })
        return commit(
          Log.add(inner.log, {
            parent: base.parent,
            input: base.input,
            status: "supplied",
            sibling: "edit",
            steps: [{ parts: [{ type: "text", text: command.text }] }],
          }),
        )
      }
    }
  }

  /** The conversation's one write: a command, as its stream (a run's under the gate: `adapter`). */
  const perform = (command: ChatCommand, signal: SessionSignal = unattended): Stream.Stream<ChatEvent, ChatError> =>
    Stream.callback<ChatEvent, ChatError>((q) => {
      const emit = (e: ChatEvent) => void Queue.offerUnsafe(q, e)
      const body =
        command.kind === "send" || command.kind === "retry" || command.kind === "edit"
          ? run(command, signal, emit)
          : Effect.try({ try: () => emit(write(command)), catch: (e) => e as ChatError })
      return Effect.exit(body).pipe(
        Effect.andThen((x) => (x._tag === "Success" ? Queue.end(q) : Queue.failCause(q, x.cause))),
      )
    })

  /** What {} runs on now; none when no main model resolves. */
  const inherited = (): ChatInherited => {
    try {
      const { pair, model } = models.resolve(undefined)
      return { model: pair, ...inheritedOf(model) }
    } catch {
      return { model: null }
    }
  }

  return {
    get log() {
      return inner.log
    },
    get settings() {
      return settings
    },
    /** The revision the conversation stands at (revision.ts). */
    revision: clock.now,
    perform,
    /** A write that asks no model (`checkout`, `drop`, `supply`), now, as the change a reader receives; a door
     *  holding the conversation's gate calls it only while no run holds it. Throws `Rejected` naming a missing node. */
    write,
    /** The Run settings edited a setting at a time (chat.ts `ChatSettingsPatch`), outside any run or between a run's
     *  steps: a run's frozen snapshot stays its own, but its next tool call reads the scope as it stands now; the next
     *  run reads the rest. Answers the event a reader receives. */
    patchSettings: (
      patch: ChatSettingsPatch,
      expectedRevision?: Revision,
    ): Extract<ChatStreamEvent, { kind: "settings" }> => {
      checkRevision(clock.now(), expectedRevision)
      settings = store.settings.patch(patch)
      return { kind: "settings", settings, revision: clock.tick() }
    },
    inherited,
    /** The conversation read whole, with the incident grant the host bound it to. */
    timeline: (): ChatTimeline => {
      const grant = store.grant()
      return {
        nodes: [...inner.log.nodes.values()].sort((a, b) => a.id - b.id),
        head: inner.log.head,
        next: inner.log.next,
        revision: clock.now(),
        settings,
        inherited: inherited(),
        ...(grant && { grant }),
      }
    },
    /** A caller's command as the door takes it, before the gate: decoded, its revision checked, the node it leaves
     *  out named (the head), and a run refused here when it could not go (no line, no model, a broken connection, a
     *  missing hat, a protocol conflict), so a door answers that before any stream or write. Throws what the wire
     *  answers (a bad shape, `StaleRevision`, `Rejected`, `NoModel`, `ConnectionError`, `ProtocolConflict`). */
    command: (raw: unknown): ChatCommand => {
      const c = decodeChatCommand(raw)
      checkRevision(clock.now(), c.expectedRevision)
      const command = chatCommandAt(c, inner.log.head)
      if (command.kind === "send" || command.kind === "retry" || command.kind === "edit") prepare(command, () => {})
      return command
    },
    /** The conversation as the run gate holds it (run-gate.ts `RunAdapter<ChatCommand, ChatEvent, ChatRunView,
     *  ChatFailure & { kind: "error" }, ChatSignal, ChatQuestion, boolean>`): the gate's signal as the run hears it, the
     *  run, its first snapshot and pure fold, whether it has written yet (its node pending, read from the log itself:
     *  a stop before that withdraws the run, after it halts it), and a failure as its readers read it. */
    adapter: {
      signal: (signal: ChatSignal, aborted: () => boolean): SessionSignal => ({ ...signal, aborted }),
      run: perform,
      initial: (): ChatRunView => chatRunStart,
      reduce: (view: ChatRunView, e: ChatEvent): ChatRunView =>
        e.kind === "exchange" || e.kind === "call" || e.kind === "changed" ? view : foldChatRun(view, e),
      written: (c: ChatCommand) => {
        const next = inner.log.next
        const named = c.kind === "retry" ? c.node : undefined
        return () =>
          inner.log.next !== next || (named !== undefined && inner.log.nodes.get(named)?.status === "pending")
      },
      fault: (_view: ChatRunView, at: number, cause: Cause.Cause<unknown>) => ({
        kind: "error" as const,
        ...chatFailure(cause),
        at,
      }),
    },
  }
}
export type ChatSession = ReturnType<typeof makeChatSession>
