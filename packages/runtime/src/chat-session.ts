// Free chat's runtime (#352): one conversation, its log of `ChatTurn`s and its Run settings, run by the protocol in
// chat-protocol.ts. Playground goes straight to the model with an optional hat, writing pack and system prompt.
// Agent uses the tavern's catalog and its own instructions. Neither mode runs a story pipeline.
// Resolve the request before claiming the gate. Write the pending turn before calling the provider and file each
// step before asking for the next one. The session and any attached readers fold the same events via chat-fold.ts.
import type { LibraryChanged } from "./outside.ts"
import type { Exchange, OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { ModelError } from "@effect-tavern/provider/src/fault.ts"
import { ProtocolConflict } from "@effect-tavern/provider/src/protocol.ts"
import { resolveWork } from "./agents/resolve.ts"
import type { ConnectionError, NoModel } from "@effect-tavern/provider/src/providers.ts"
import { Effect, Queue, Schema, Stream } from "effect"
import { makeAgentMailbox, persistedCheckpoint, type AgentCheckpoint, type AgentMailbox } from "./agent-core/index.ts"
import {
  chatTurnWrote,
  filterChatSettingsPatch,
  type ChatInput,
  type ChatRunSnapshot,
  type ChatSettingsPatch,
  type ChatStepInput,
  type ChatTurn,
} from "./chat.ts"
import { chatRunStart, foldChatRun, settleSteps, suspendSteps } from "./chat-fold.ts"
import { trackChatCalls, traceChatMessages } from "./chat-calls.ts"
import {
  recordStands,
  type ChatCommand,
  type ChatInherited,
  type ChatRunView,
  type ChatStreamEvent,
} from "./chat-protocol.ts"
import { chatBodies, externalizeInput, type ChatBodies } from "./attachment-cas.ts"
import type { ObservationSlice } from "./chat-observe.ts"
import { formatChatInput } from "./chat-request.ts"
import { inheritedOf, type ChatModels } from "./chat-run-settings.ts"
import { createChatStore, type ChatFiled, type ChatStore } from "./chat-store.ts"
import type { ChatCatalog, ChatSignal } from "./chat-tools.ts"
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
import { NodeId, type ObjectId, type PackId } from "./ids.ts"
import type { Layer } from "./layer.ts"
import * as Log from "./log.ts"
import { filled } from "./prompt-input.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision, revisionClock, type Revision, type RevisionClock, type StaleRevision } from "./revision.ts"
import type { ChatCall } from "./session.ts"

export type { ChatModels } from "./chat-run-settings.ts"
/** What a chat command's stream can fail with. */
export type ChatError = ModelError | Rejected | ConnectionError | NoModel | ProtocolConflict | StaleRevision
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
  interface ActiveRunInput {
    readonly mailbox: AgentMailbox
    readonly blobs: Map<ObjectId, string>
    readonly bodies: ChatBodies
    readonly node: NodeId
    readonly turnIndex: number
    readonly mode: ChatRunSnapshot["mode"]
    readonly inputsByContent: Map<string, ChatStepInput[]>
  }
  let activeRun: ActiveRunInput | undefined
  const deliver = (kind: "steer" | "followUp", input: ChatInput): boolean => {
    if (!activeRun) return false
    if (!filled(input)) throw new Rejected({ message: `${kind}: a message needs text` })
    const { resolved, stored } = externalizeInput(input, activeRun.blobs, (hashes) => {
      const found = new Map(store.readBlobs(hashes))
      for (const h of hashes) {
        const mem = activeRun?.blobs.get(h)
        if (mem !== undefined) found.set(h, mem)
      }
      return found
    })
    activeRun.bodies.keepInput(activeRun.node, activeRun.turnIndex, stored)
    const content = formatChatInput(resolved, activeRun.mode)
    const key = `${kind}\0${content}`
    const queue = activeRun.inputsByContent.get(key) ?? []
    queue.push({ mode: kind, input: stored })
    activeRun.inputsByContent.set(key, queue)
    if (kind === "steer") activeRun.mailbox.steer({ role: "user", content })
    else activeRun.mailbox.followUp({ role: "user", content })
    return true
  }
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
                  ...restored.resume.checkpoint,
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
                  json: persistedCheckpoint(checkpoint) as unknown as Schema.Json,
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
      // the write reads the Stop in the same step: a run stopped before it writes nothing
      const pending = yield* Effect.uninterruptible(
        Effect.sync(() => {
          if (signal.stopped()) return undefined
          if (command.kind === "resume") say(file(Log.replace(inner.log, { ...p.node, status: "pending" }), null))
          else say(file(p.inPlace ? Log.replace(inner.log, p.node) : Log.add(inner.log, p.node)))
          return p.node
        }),
      )
      if (!pending) return
      const id = (at.node = pending.id)
      const sdk = p.model.model
      const model = typeof sdk === "string" ? sdk : sdk.modelId
      const tracker = trackChatCalls(
        model,
        p.request,
        (call) => {
          calls.push(call)
          emit(call)
        },
        (messages) => traceChatMessages(p.request.messages, p.request.traces ?? [], messages),
      )
      const now = (abortedMessage?: string): ChatTurn => ({
        ...view.turn!,
        steps: settleSteps(view.turn!.steps, abortedMessage),
      })
      const suspendNow = (waitingIds: ReadonlySet<string>): ChatTurn => ({
        ...view.turn!,
        steps: suspendSteps(view.turn!.steps, waitingIds),
      })
      const chain = [...Log.chain(inner.log, p.node.parent), p.node]
      const bodies = chatBodies(chain, blobs, store.readBlobs)
      const mailbox = makeAgentMailbox()
      const inputsByContent = new Map<string, ChatStepInput[]>()
      const currentRun: ActiveRunInput = {
        mailbox,
        blobs,
        bodies,
        node: id,
        turnIndex: chain.length - 1,
        mode: p.node.run?.mode,
        inputsByContent,
      }
      activeRun = currentRun
      const takeDelivered = (mode: "steer" | "followUp", content: string): ChatStepInput => {
        const key = `${mode}\0${content}`
        const list = inputsByContent.get(key)
        const hit = list?.shift()
        if (list && !list.length) inputsByContent.delete(key)
        return hit ?? { mode, input: { text: content } }
      }
      return yield* runChatAgent({
        p,
        id,
        lease,
        tracker,
        signal,
        store,
        catalog,
        bodies,
        mailbox,
        takeDelivered,
        emit,
        say,
        file,
        log: () => inner.log,
        now,
        suspendNow,
        view: () => view,
        ...(resumeInvocation && { resume: resumeInvocation }),
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeRun === currentRun) activeRun = undefined
          }),
        ),
        Effect.mapError((cause) => cause as ChatError),
      )
    })

  /** The writes that ask no model, at once. */
  const write = (command: Exclude<ChatCommand, RunCommand | { kind: "steer" | "followUp" }>): ChatStreamEvent => {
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
          : command.kind === "steer" || command.kind === "followUp"
            ? Effect.try({
                try: () => {
                  if (!deliver(command.kind, command.input))
                    throw new Rejected({ message: `${command.kind}: no run is in flight` })
                },
                catch: (e) => e as ChatError,
              })
            : Effect.try({
                try: () => emit(write(command)),
                catch: (e) => e as ChatError,
              })
      return Effect.exit(body).pipe(
        Effect.andThen((x) => (x._tag === "Success" ? Queue.end(q) : Queue.failCause(q, x.cause))),
      )
    })

  /** What was observed of `slice`, put on its last turn while every turn it was read from stands as it was. Quiet: the
   *  revision stays, so a line being written against it still goes, and a run in flight keeps the request it left with.
   *  False: the turns have changed or gone, and nothing is written. */
  const observe = ({ path, turns, anchor }: ObservationSlice, text: string): boolean => {
    if (path.some((t) => inner.log.nodes.get(t.id) !== t)) return false
    inner.commit(Log.amend(inner.log, anchor, { observation: { text, nodeIds: turns.map((t) => t.id) } }), {
      node: anchor,
      calls: [],
      quiet: true,
    })
    return true
  }

  /** What {} runs on now: Agent's chat work as it is set. A playground has nothing of its own until its player picks. */
  const inherited = (): ChatInherited => {
    try {
      const author = settings.mode === "agent" ? catalog?.author?.() : undefined
      const own = author && resolveWork(author, "chat")
      const { pair, model } = models.resolve(own?.settings.model, undefined, own)
      return { model: pair, ...inheritedOf(model), ...(own?.settings.effort && { effort: own.settings.effort }) }
    } catch {
      return { model: null }
    }
  }

  /** The Run settings edited a setting at a time, during a run too: a run keeps its frozen snapshot, the next one reads
   *  them. */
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
    deliver,
    patchSettings,
    inherited,
    observe,
    prepare,
    prepared,
    resumed,
    fold: (view, event) =>
      event.kind === "exchange" || event.kind === "call" || event.kind === "changed" ? view : foldChatRun(view, event),
    start: chatRunStart,
  })
}
export type ChatSession = ReturnType<typeof makeChatSession>
