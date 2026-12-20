// Free chat's runtime (#352 M1.2): one conversation, its log of `ChatTurn`s and its Run settings, run by the protocol
// in chat-protocol.ts. A chat is naked by default: the main model unless the conversation names one, no system message
// unless the player wrote one, no persona, pack, card, policy or RP pipeline, no hat unless one is chosen, no window
// but a ceiling the conversation set, no dream, motifs or polish, and a sampling knob nobody set is never sent. Nothing
// here builds a ContextEngine, a WorldEngine or an ExecutionPlan.
// A run refuses what cannot go before anything is written (no model, a broken connection, a missing hat, a protocol
// conflict: provider protocol.ts), freezes its `ChatRunSnapshot` (what the request actually ran with, resolved) onto a
// node written `pending` before any model is asked, and settles that node on every way out: `generated`, `truncated`
// (the upstream cut it for length or a filter; what it wrote stays), `stopped` (the player's Stop; what it wrote
// stays), `failed` (the error passes through as the upstream said it, over-context included). The model is behind one
// seam (`ChatExecutor`) that yields loop events step by step, tool calls among them, folded by the one pure reducer
// (chat-fold.ts) into the turn in flight and, settled, the node's steps. Today the seam is the provider's streaming call,
// one step, no tools (`streamOnce`); the provider's tool loop drops in behind it unchanged. The run is a plain
// `(command, signal) => Stream` beside a pure reducer, so a run gate (one run per conversation, late attach, stop) holds
// it as it holds a story's turn.
import { CallCadenceRef, type CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import type { OnExchange, Exchange } from "@effect-tavern/provider/src/exchange.ts"
import { readFault, type Fault, type ModelError } from "@effect-tavern/provider/src/fault.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { checkProtocolCompatibility, ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import type { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import type { StageTool } from "@effect-tavern/provider/src/stage-tool.ts"
import { Cause, Effect, Exit, Queue, Stream } from "effect"
import {
  chatTurnProse,
  type ChatInput,
  type ChatModelPair,
  type ChatSettings,
  type ChatTurn,
  type ChatTurnStatus,
} from "./chat.ts"
import {
  streamOnce,
  type ChatCall,
  type ChatExecution,
  type ChatExecutor,
  type ChatLoopEvent,
  type ChatSignal,
} from "./chat-execute.ts"
import { chatRunStart, foldChatRun, settleSteps } from "./chat-fold.ts"
import {
  applyChatSettingsPatch,
  chatCommandAt,
  chatFailure,
  decodeChatCommand,
  normalizeChatSettings,
  type ChatCommand,
  type ChatInherited,
  type ChatRunView,
  type ChatSettingsPatch,
  type ChatStreamEvent,
  type ChatTimeline,
} from "./chat-protocol.ts"
import { chatCallOptions, chatRequest, hatProtocol, inheritedOf, runSnapshot, userText } from "./chat-request.ts"
import type { Hat } from "./fragment.ts"
import type { NodeId } from "./ids.ts"
import * as Log from "./log.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision, revisionClock, type RevisionClock, type StaleRevision } from "./revision.ts"
import type { ObjectId } from "./storage.ts"

// ───────── Ports ─────────

/** What a commit files beside its change, in the same store write: the calls the run made since its last filing, and
 *  the texts kept whole by hash that the change's nodes name (`chatTurnBlobHashes`: a long system prompt, a large tool
 *  output) and the store may not hold yet. */
export interface ChatFiled {
  readonly node: NodeId
  readonly calls: readonly ChatCall[]
  readonly blobs?: ReadonlyMap<ObjectId, string>
}
/** A conversation's persistence: its log (one holder at a time, as a story's: session.ts `Store`) and its Run settings. */
export interface ChatStore extends Log.Store<ChatTurn, ChatFiled> {
  readonly settings: { readonly read: () => ChatSettings | undefined; readonly write: (s: ChatSettings) => void }
}
/** The models a chat runs on: the conversation's pair, or the main model when it names none (with the pair that is,
 *  for the snapshot). Throws `NoModel` or `ConnectionError`. A connection's routing hat is never the chat's. */
export interface ChatModels {
  readonly resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
  ) => { readonly pair: ChatModelPair; readonly model: Model }
}

/** A store in memory: the log, the settings, and every call and blob filed (the SDK's and the tests'). */
export const memoryChatStore = (settings: ChatSettings = {}) => {
  const store = {
    saved: undefined as Log.Snapshot<ChatTurn> | undefined,
    settingsSaved: settings,
    calls: [] as ChatCall[],
    blobs: new Map<ObjectId, string>(),
    read: () => store.saved,
    write: (_change: Log.Change<ChatTurn>, log: Log.Log<ChatTurn>, meta?: ChatFiled) => {
      store.saved = Log.snapshot(log)
      if (meta) store.calls.push(...meta.calls)
      for (const [hash, text] of meta?.blobs ?? []) store.blobs.set(hash, text)
    },
    settings: {
      read: () => store.settingsSaved,
      write: (s: ChatSettings) => {
        store.settingsSaved = s
      },
    },
  }
  return store satisfies ChatStore
}

// ───────── The session ─────────

/** What a chat command's stream can fail with. */
export type ChatError = ModelError | Rejected | ConnectionError | NoModel | ProtocolConflict | StaleRevision
/** What a command's stream says: the reader's events, and the logbook's (each HTTP exchange as it happens, each call). */
export type ChatEvent =
  | ChatStreamEvent
  | {
      readonly kind: "exchange"
      readonly node?: NodeId
      readonly attempt: number
      readonly model: string
      readonly exchange: Exchange
    }
  | ChatCall
type RunCommand = Extract<ChatCommand, { kind: "send" | "retry" | "edit" }>
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/** A run nobody attends: no Stop comes, and a question is answered none. */
const unattended: ChatSignal = { stopped: () => false, onStop: Effect.never }

/** A failed or cut turn's fault as the node keeps it: no stack. */
const kept = ({ stack: _stack, ...f }: Fault): Fault => f
/** Whether a turn holds anything the model or the player wrote. */
const wrote = (t: ChatTurn) =>
  !!chatTurnProse(t).trim() || t.steps.some((s) => s.parts.some((p) => p.type === "tool-call"))

export const makeChatSession = ({
  store,
  models,
  hat: hatOf = () => undefined,
  tools: toolsFor = () => ({}),
  execute = streamOnce,
  revision: clock = revisionClock(),
}: {
  /** The log and the settings; none: in memory, settings `{}`. */
  store?: ChatStore
  models: ChatModels
  /** A hat of the player's by id, read per request (the library's `/hats`). */
  hat?: (id: string) => Hat | undefined
  /** The tools a conversation's settings put in force (M2's catalog: `enabledToolGroups`, `externalMcpIds`, `scope`);
   *  none until then. */
  tools?: (settings: ChatSettings) => Readonly<Record<string, StageTool>>
  /** The model execution seam; the provider's streaming call by default. */
  execute?: ChatExecutor
  revision?: RevisionClock
}) => {
  const inner = Log.hold<ChatTurn, ChatFiled>(store)
  let settings = normalizeChatSettings(store?.settings.read() ?? {})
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
    const s = settings
    const { pair, model } = models.resolve(s.model ?? undefined, onExchange)
    const hat = s.hat ? hatOf(s.hat) : undefined
    if (s.hat && !hat) throw new Rejected({ message: `no hat ${s.hat}` })
    const tools = toolsFor(s)
    const names = Object.keys(tools)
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
    return { node, inPlace, model, tools, request, options: chatCallOptions(s, hat), blobs }
  }

  /** A run: the turn prepared, its node written pending (nothing once the run was stopped first), the model asked, the
   *  node settled however the run ends. */
  const run = (command: RunCommand, signal: ChatSignal, emit: (e: ChatEvent) => void): Effect.Effect<void, ChatError> =>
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
            ? { node: written[1].node!.id, calls: calls.splice(0), ...(blobs.size && { blobs: new Map(blobs) }) }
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
      let open: { step: number; at: number; sent?: CompiledCache } | undefined
      let finish: { reason: string; raw?: string } | undefined
      const call = (rest: Partial<ChatCall> & Pick<ChatCall, "step" | "at">): ChatCall => ({
        kind: "call",
        phase: "chat",
        node: id,
        msgs: open?.sent?.messages ?? [],
        out: undefined,
        usage: NO_USAGE,
        ms: Date.now() - rest.at,
        ...(model && { model }),
        ...(rest.step === 0 && { window: p.request.window }),
        ...(open?.sent?.off && { cache: "off" as const }),
        ...rest,
      })
      const now = (): ChatTurn => ({ ...pending, steps: settleSteps(view.turn?.steps ?? []) })
      const onLoop = (e: ChatLoopEvent) => {
        switch (e.kind) {
          case "step-start":
            // the step before ended with its tools settled: what it did is kept before the next is asked
            if (e.step > 0 && now().steps.some((s) => s.parts.some((q) => q.type === "tool-call")))
              say(file(Log.replace(inner.log, now())))
            open = { step: e.step, at: Date.now() }
            return say({ kind: "step", node: id, step: e.step })
          case "part":
            return say({ kind: "part", node: id, step: e.step, part: e.part })
          case "tool-start":
            return say({
              kind: "tool-start",
              node: id,
              step: e.step,
              toolCallId: e.toolCallId,
              name: e.name,
              input: e.input,
            })
          case "tool-end":
            return say({ kind: "tool-end", node: id, step: e.step, call: e.call })
          case "step-call": {
            const { kind: _kind, messages, finishReason, ...rest } = e
            const filed = call({ ...rest, msgs: messages, finishReason })
            open = undefined
            calls.push(filed)
            return emit(filed)
          }
          case "done":
            finish = { reason: e.finishReason, ...(e.rawFinishReason && { raw: e.rawFinishReason }) }
        }
      }
      const execution: ChatExecution = {
        model: p.model,
        messages: p.request.messages,
        options: {
          ...p.options,
          onSend: (sent) => {
            if (open) open.sent = sent
          },
        },
        tools: p.tools,
        blobs: { put: (hash, text) => void blobs.set(hash, text) },
        signal,
      }
      /** The node settled, a call still open filed as it ended (cut, or failed with what it wrote). Nothing goes on the
       *  stream once nobody reads it (`quiet`: the run was interrupted). */
      const settle = (status: ChatTurnStatus, o: { fault?: Fault; error?: ModelError; quiet?: boolean } = {}) => {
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
          if (!o.quiet) emit(cut)
        }
        const change = file(Log.replace(inner.log, { ...now(), status, ...(o.fault && { fault: kept(o.fault) }) }))
        if (!o.quiet) say(change)
      }
      const exit = yield* Effect.exit(
        Stream.runForEach(execute(execution).pipe(Stream.interruptWhen(signal.onStop)), (e) =>
          Effect.sync(() => onLoop(e)),
        ).pipe(
          Effect.provideService(CallCadenceRef, "session"),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              if (inner.log.nodes.get(id)?.status === "pending")
                settle(signal.stopped() ? "stopped" : "failed", { quiet: true })
            }),
          ),
        ),
      )
      if (Exit.isSuccess(exit)) {
        if (signal.stopped() || !finish) return settle("stopped")
        if (finish.reason !== "length" && finish.reason !== "content-filter") return settle("generated")
        const message = `output cut off upstream (finishReason: ${finish.reason}${finish.raw ? `, ${finish.raw}` : ""})`
        return settle("truncated", { fault: { code: "upstream", status: 200, message, ...(model && { model }) } })
      }
      // a failure after a Stop is the Stop's
      if (signal.stopped()) return settle("stopped")
      const error = Cause.findErrorOption(exit.cause)
      if (error._tag === "None") return yield* Effect.failCause(exit.cause)
      settle("failed", { fault: readFault(error.value), error: error.value })
      return yield* Effect.fail(error.value)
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
  const perform = (command: ChatCommand, signal: ChatSignal = unattended): Stream.Stream<ChatEvent, ChatError> =>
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
    get settings(): ChatSettings {
      return settings
    },
    /** The revision the conversation stands at (revision.ts). */
    revision: clock.now,
    perform,
    /** The Run settings edited, outside any run: a run's frozen snapshot stays its own, the next run reads the new ones.
     *  Answers the event a reader receives. */
    patchSettings: (patch: ChatSettingsPatch): Extract<ChatStreamEvent, { kind: "settings" }> => {
      checkRevision(clock.now(), patch.expectedRevision)
      const next = applyChatSettingsPatch(settings, patch)
      store?.settings.write(next)
      settings = next
      return { kind: "settings", settings, revision: clock.tick() }
    },
    inherited,
    /** The conversation read whole (the host adds the grant it holds). */
    timeline: (): ChatTimeline => ({
      nodes: [...inner.log.nodes.values()].sort((a, b) => a.id - b.id),
      head: inner.log.head,
      next: inner.log.next,
      revision: clock.now(),
      settings,
      inherited: inherited(),
    }),
    /** A caller's command as the door takes it, before the gate: decoded, its revision checked, the node it leaves
     *  out named (the head). Throws what the wire answers (a bad shape, `StaleRevision`, `Rejected`). */
    command: (raw: unknown): ChatCommand => {
      const c = decodeChatCommand(raw)
      checkRevision(clock.now(), c.expectedRevision)
      return chatCommandAt(c, inner.log.head)
    },
    /** The conversation as the run gate holds it (run-gate.ts `RunAdapter<ChatCommand, ChatEvent, ChatRunView,
     *  ChatFailure & { kind: "error" }, ChatSignal, ChatQuestion, boolean>`): the gate's signal as the run hears it, the
     *  run, its first snapshot and pure fold, whether it has written yet (its node pending, read from the log itself:
     *  a stop before that withdraws the run, after it halts it), and a failure as its readers read it. */
    adapter: {
      signal: (signal: ChatSignal): ChatSignal => signal,
      run: perform,
      initial: (): ChatRunView => chatRunStart,
      reduce: (view: ChatRunView, e: ChatEvent): ChatRunView =>
        e.kind === "exchange" || e.kind === "call" ? view : foldChatRun(view, e),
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
