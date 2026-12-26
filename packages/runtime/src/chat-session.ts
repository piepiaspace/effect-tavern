// Free chat's runtime (#352): one conversation, its log of `ChatTurn`s and its Run settings, run by the protocol in
// chat-protocol.ts. Playground goes straight to the model with an optional hat, writing pack and system prompt.
// Agent uses the tavern's catalog and its own instructions. Neither mode runs a story pipeline.
// Resolve the request before claiming the gate. Write the pending turn before calling the provider and file each
// step before asking for the next one. The session and any attached readers fold the same events via chat-fold.ts.
import type { LibraryChanged } from "./outside.ts"
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import type { Exchange, OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { ModelError, readFault, type Fault } from "@effect-tavern/provider/src/fault.ts"
import { ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import type { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import type { ToolLoopError, ToolLoopEvent, ToolLoopOutcome } from "@effect-tavern/provider/src/tool-events.ts"
import { runToolLoop } from "@effect-tavern/provider/src/tool-loop.ts"
import { Cause, Effect, Exit, Queue, Schema, Stream } from "effect"
import type { AgentCheckpoint } from "./agent-core/index.ts"
import {
  chatTurnProse,
  chatTurnWrote,
  filterChatSettingsPatch,
  type ChatSettingsPatch,
  type ChatTurn,
  type ChatTurnStatus,
} from "./chat.ts"
import { chatRunStart, foldChatRun, settleSteps } from "./chat-fold.ts"
import { trackChatCalls } from "./chat-calls.ts"
import {
  recordStands,
  type ChatCommand,
  type ChatInherited,
  type ChatRunView,
  type ChatStreamEvent,
} from "./chat-protocol.ts"
import { chatBodies } from "./attachment-cas.ts"
import { type ChatModels, inheritedOf } from "./chat-request.ts"
import { createChatStore, type ChatFiled, type ChatStore } from "./chat-store.ts"
import { chatResult, chatTools, toolFact, type ChatCatalog, type ChatSignal } from "./chat-tools.ts"
import { runChatAgent } from "./chat-session-agent.ts"
import {
  prepareChat,
  restoreChat,
  type PublicRunCommand,
  type ResumeCommand,
  type RunCommand,
} from "./chat-session-plan.ts"
import { chatSessionApi } from "./chat-session-api.ts"
import type { Hat } from "./fragment.ts"
import { NodeId, RunId, type PackId } from "./ids.ts"
import type { Layer } from "./layer.ts"
import * as Log from "./log.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision, revisionClock, type Revision, type RevisionClock, type StaleRevision } from "./revision.ts"
import type { ChatCall } from "./session.ts"

export type { ChatModels } from "./chat-request.ts"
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

/** A run nobody attends: no Stop comes, and a question is answered none. */
const unattended: ChatSignal = { stopped: () => false, onStop: Effect.never, ask: () => Effect.succeedNone }

/** A failed turn's fault as the node keeps it: no stack. */
const kept = ({ stack: _stack, ...f }: Fault): Fault => f

export const makeChatSession = ({
  store = createChatStore(),
  models,
  hat: hatOf = () => undefined,
  pack: packOf = () => undefined,
  catalog,
  revision: clock = revisionClock(),
}: {
  /** The log, the blobs, the settings and the grant; none: a chat in memory. */
  store?: ChatStore
  models: ChatModels
  /** A hat of the player's by id, read per request (the library's `/hats`). */
  hat?: (id: string) => Hat | undefined
  pack?: (id: PackId) => Layer | undefined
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
  const again = (t: ChatTurn) => t.status === "failed" && !chatTurnWrote(t) && !Log.children(inner.log, t.id).length

  const planDeps = () => ({
    store,
    models,
    hatOf,
    packOf,
    catalog,
    get,
    log: () => inner.log,
    settings: () => settings,
    again,
  })
  const prepare = (command: PublicRunCommand, onExchange: OnExchange) => prepareChat(planDeps(), command, onExchange)
  const restore = (command: ResumeCommand, onExchange: OnExchange) => restoreChat(planDeps(), command, onExchange)

  // A preflight belongs to this decoded command alone. Bind the stream observer only once the gate starts it.
  const prepared = new WeakMap<PublicRunCommand, (observe: OnExchange) => ReturnType<typeof prepare>>()
  const resumed = new WeakSet<object>()
  /** A run: the turn prepared, its node written pending (nothing once the run was stopped first), the tool loop run
   *  over it, the node settled however the run ends. */
  const run = (
    command: RunCommand,
    signal: SessionSignal,
    emit: (e: ChatEvent) => void,
    lease: string,
  ): Effect.Effect<void, ChatError> =>
    Effect.gen(function* () {
      const at: { node?: NodeId } = {}
      let serial = 0
      const onExchange: OnExchange = (exchange, model) => {
        if (exchange.kind === "request") serial++
        emit({ kind: "exchange", ...(at.node !== undefined && { node: at.node }), attempt: serial, model, exchange })
      }
      const ready = command.kind === "resume" ? undefined : prepared.get(command)
      if (command.kind !== "resume") prepared.delete(command)
      const restored = yield* Effect.try({
        try: () =>
          command.kind === "resume"
            ? restore(command, onExchange)
            : ready
              ? ready(onExchange)
              : prepare(command, onExchange),
        catch: (e) => e as ChatError,
      })
      const p =
        command.kind === "resume"
          ? yield* Effect.try({
              try: () => {
                const checkpoint = command.checkpoint
                const claimed = store.claimCheckpoint?.(
                  NodeId.make(checkpoint.node),
                  checkpoint.runId,
                  checkpoint.generation,
                )
                if (!claimed)
                  throw new Rejected({ message: `node ${checkpoint.node}: suspended checkpoint was already claimed` })
                if (!("resume" in restored) || !restored.resume)
                  throw new Rejected({ message: `node ${checkpoint.node}: suspended invocation could not be restored` })
                const json = {
                  ...(checkpoint.json as unknown as AgentCheckpoint),
                  generation: claimed.generation,
                }
                return {
                  ...restored,
                  resume: { ...restored.resume, checkpoint: json },
                }
              },
              catch: (e) => e as ChatError,
            })
          : restored
      const calls: ChatCall[] = []
      const { blobs } = p
      /** A write of the run's node, with the calls and the kept texts gathered since the last one. */
      const file = (written: Log.Written<ChatTurn>, checkpoint?: AgentCheckpoint | null) => {
        if (!calls.length && !blobs.size && !p.foreign.length && checkpoint === undefined) return commit(written)
        const bodies = blobs.size ? new Map(blobs) : undefined
        blobs.clear()
        const node = written[1].node!.id
        return commit(written, {
          node,
          calls: calls.splice(0),
          mediaLease: lease,
          ...(bodies && { bodies }),
          ...(checkpoint === null
            ? { checkpoint: null }
            : checkpoint && {
                checkpoint: {
                  runId: checkpoint.runId,
                  generation: checkpoint.generation,
                  json: checkpoint as unknown as Schema.Json,
                },
              }),
        })
      }
      let view: ChatRunView = chatRunStart
      const say = (e: ChatStreamEvent) => {
        view = foldChatRun(view, e)
        emit(e)
      }
      const resumeInvocation = "resume" in p ? p.resume : undefined
      const runId = ("runId" in p && p.runId) || RunId.make(crypto.randomUUID())
      const initial: AgentCheckpoint = resumeInvocation?.checkpoint ?? {
        runId,
        generation: 0,
        step: 0,
        reserve: false,
        messagesBeforeSealedResponse: [],
        sealedAssistantResponse: [],
        slots: [],
        queuedSteering: [],
        queuedFollowUp: [],
      }
      const durable = p.settings.mode === "agent"
      // the write reads the Stop in the same step: a run stopped before it writes nothing
      const pending = yield* Effect.uninterruptible(
        Effect.sync(() => {
          if (signal.stopped()) return undefined
          if (command.kind === "resume") say(file(Log.replace(inner.log, { ...p.node, status: "pending" }), initial))
          else say(file(p.inPlace ? Log.replace(inner.log, p.node) : Log.add(inner.log, p.node)))
          return p.node
        }),
      )
      if (!pending) return
      const id = (at.node = pending.id)
      const sdk = p.model.model
      const model = typeof sdk === "string" ? sdk : sdk.modelId
      const tracker = trackChatCalls(model, p.request.window, (call) => {
        calls.push(call)
        emit(call)
      })
      const now = (): ChatTurn => ({ ...view.turn!, steps: settleSteps(view.turn!.steps) })
      if (durable) {
        const bodies = chatBodies([...Log.chain(inner.log, p.node.parent), p.node], blobs, store.readBlobs)
        return yield* runChatAgent({
          p,
          id,
          lease,
          tracker,
          signal,
          store,
          catalog,
          bodies,
          emit,
          say,
          file,
          log: () => inner.log,
          now,
          view: () => view,
          settings: () => settings,
          patchSettings,
          ...(resumeInvocation && { resume: resumeInvocation }),
        }).pipe(Effect.mapError((cause) => cause as ChatError))
      }
      let finish: string | undefined
      let outcome: ToolLoopOutcome | undefined
      const onLoop = (e: ToolLoopEvent) => {
        if (signal.aborted?.()) return
        switch (e.kind) {
          case "deliver-text":
          case "tool-input-delta":
            return
          case "step-start":
            // the step before ended with its tools settled: what it did is kept before the next is asked
            if (e.step > 0 && now().steps.some((s) => s.parts.some((q) => q.type === "tool-call")))
              say(file(Log.replace(inner.log, now())))
            tracker.start(e)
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
          case "step-end":
            finish = e.call.finishReason
            return say(tracker.end(e, id))
          case "tool-start":
            return say({ kind: "tool-start", node: id, step: e.step, toolCallId: e.toolCallId })
          case "tool-end":
            return say({ kind: "tool-end", node: id, step: e.step, call: toolFact(e.trace) })
          case "done":
            outcome = e.outcome
        }
      }
      // Stop keeps partial output. Abort leaves recovery to the next open because the store may be gone.
      const settle = (
        status: ChatTurnStatus,
        o: { fault?: Fault; error?: ModelError; truncation?: ChatTurn["truncation"] } = {},
      ) => {
        if (signal.aborted?.()) return
        const stats = tracker.settle(o.error, () => chatTurnProse(now()))
        const change = file(
          Log.replace(inner.log, {
            ...now(),
            status,
            stats: { ...stats, waitMs: view.turn?.stats?.waitMs ?? 0 },
            ...(o.truncation && { truncation: o.truncation }),
            ...(o.fault && { fault: kept(o.fault) }),
          }),
        )
        say(change)
      }
      const bodies = chatBodies([...Log.chain(inner.log, p.node.parent), p.node], blobs, store.readBlobs)
      const tools = yield* chatTools({
        enableAutoApply: () => patchSettings({ autoApply: true }),
        foreign: p.foreign,
        lease,
        format: p.model.format,
        catalog,
        ops: p.ops,
        changes: { announce: (changes) => Effect.sync(() => emit({ kind: "changed", changes })) },
        scope: () => (settings.mode !== "agent" ? "readonly" : settings.autoApply ? "admin" : "workspace"),
        grant: p.grant,
        signal,
        bodies,
      })
      const events = runToolLoop(p.model, p.request.messages, {
        tools,
        budget: { maxIdenticalToolSteps: 2 },
        call: p.options,
        stop: signal,
        rewriteResult: chatResult({ put: bodies.keepOutput }),
      })
      const exit = yield* Effect.exit(
        Stream.runForEach(events, (e) => Effect.sync(() => onLoop(e))).pipe(
          Effect.provideService(CallCadenceRef, "session"),
        ),
      )
      if (Exit.isSuccess(exit)) {
        if (signal.stopped() || !outcome || outcome.status === "stopped") return settle("stopped")
        if (outcome.status === "completed") return settle("generated")
        return settle("truncated", { truncation: outcome.reason })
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
      if (error && finish === "content-filter" && chatTurnProse(now()).trim())
        return settle("truncated", { truncation: "content-filter" })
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
        recordStands("drop", settings)
        get(command.node)
        return commit(Log.drop(inner.log, command.node))
      case "supply": {
        const base = get(command.node)
        recordStands("supply", settings)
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
  const perform = (
    command: RunCommand | ChatCommand,
    signal: SessionSignal = unattended,
  ): Stream.Stream<ChatEvent, ChatError> =>
    Stream.callback<ChatEvent, ChatError>((q) => {
      const emit = (e: ChatEvent) => void Queue.offerUnsafe(q, e)
      const lease = crypto.randomUUID()
      const body =
        command.kind === "send" || command.kind === "retry" || command.kind === "edit" || command.kind === "resume"
          ? run(command, signal, emit, lease).pipe(
              Effect.ensuring(Effect.sync(() => catalog?.external?.release(lease))),
            )
          : Effect.try({
              try: () => emit(write(command)),
              catch: (e) => e as ChatError,
            })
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

  /** The Run settings edited a setting at a time, outside any run or between a run's steps: a run's frozen snapshot stays
   *  its own, but its next tool call reads the scope as it stands now; the next run reads the rest. */
  const patchSettings = (patch: ChatSettingsPatch, expectedRevision?: Revision) => {
    checkRevision(clock.now(), expectedRevision)
    settings = store.settings.patch(filterChatSettingsPatch(settings.mode, patch))
    return { settings, revision: clock.tick() }
  }
  return chatSessionApi({
    inner,
    store,
    clock,
    commit,
    get,
    getSettings: () => settings,
    perform,
    write,
    patchSettings,
    inherited,
    prepare,
    prepared,
    resumed,
    fold: (view, event) =>
      event.kind === "exchange" || event.kind === "call" || event.kind === "changed" ? view : foldChatRun(view, event),
    start: chatRunStart,
  })
}
export type ChatSession = ReturnType<typeof makeChatSession>
