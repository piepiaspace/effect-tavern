// The host's half of the view protocol (protocol.ts): what any page that mounts a view's document (buildFrontendDocument)
// runs beside it, the client's reader one caller among others. It hands the frame its port, keeps what the view holds
// (its snapshot, its history window, the draft's text) and sends what changed, a frame at a time, as one message; runs
// the view's commands one at a time, its snapshot flushed before each answer; and passes a read or a control (a stop, a
// skip) on at once.
import { Deferred, Effect, Exit, FiberHandle, FiberSet, JsonPatch, Option, Schema, Scope, Semaphore } from "effect"
import { foldHistory, historyDelta, historyWindow, isEmptyDelta } from "./history.ts"
import {
  decodeGuestMessage,
  type CommittedTurnView,
  type FrameMessage,
  type FrontendControlSignal,
  type FrontendDiagnostic,
  type FrontendRpcCall,
  type FrontendSnapshot,
  type FrontendStatus,
  type HistoryDelta,
  type HostToGuestMessage,
  type InFlightDraftView,
  type SnapshotReason,
} from "./protocol.ts"
import type { ViewHistory } from "./schema.ts"

/** The frame a view's document is loaded into, as the host reads it: an `<iframe>` (its `srcdoc` the document), or
 *  anything that loads a document and posts to it the same way. */
export interface FrontendFrame {
  readonly contentWindow: {
    readonly postMessage: (message: unknown, targetOrigin: string, transfer: MessagePort[]) => void
  } | null
  readonly addEventListener: (type: "load", listener: () => void) => void
  readonly removeEventListener: (type: "load", listener: () => void) => void
}

/** What a view's call answers: a command's snapshot after it, a read's value (`previewAct`). */
export interface RpcAnswer {
  readonly snapshot?: FrontendSnapshot
  readonly value?: unknown
}

/** A call refused: its code (`stale-revision`, `busy`, `rejected`, …), where the story stands when stale, and the
 *  snapshot of it the view is given before the refusal reaches it. */
export class RpcRefused extends Schema.TaggedError<RpcRefused>()("tavern/RpcRefused", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  snapshot: Schema.optionalKey(Schema.declare((u): u is FrontendSnapshot => typeof u === "object" && u !== null)),
}) {}

export interface FrontendHostHandlers {
  readonly viewId: string
  /** The snapshot the document was built with, its `history` the whole line up to its turn when the view declares
   *  `history` (the host cuts the window the document carries and keeps it from there). */
  readonly initialSnapshot?: FrontendSnapshot
  /** The view's declared history window (`ViewSpec.history`): none, the view reads no history. */
  readonly history?: ViewHistory
  /** A control signal, handled the moment it arrives: never queued behind an `rpc` in flight. */
  readonly onControl?: (signal: FrontendControlSignal) => void
  readonly onFill?: (payload: { readonly text?: string; readonly note?: string }) => void
  readonly onLightbox?: (catalog: string, item: string) => void
  /** A command or a read (`earlier` the host answers itself from the line it holds). */
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<RpcAnswer>
  readonly onDiagnostic?: (diagnostic: FrontendDiagnostic) => void
}

export interface FrontendHostSession {
  /** A new snapshot, its `history` the whole line up to its turn when the view declares one: an update also says what
   *  changed in it (`state:patch`, `theater:update`, `theme:change`, and the history since the revision the view
   *  holds); `init` and `checkout` carry the view's window afresh. */
  readonly pushSnapshot: (reason: "init" | "update" | "checkout", snapshot: FrontendSnapshot) => void
  /** The run in flight opened, moved on, wrote its node or ended (null): its text apart, by `pushDraftText`. */
  readonly pushDraft: (draft: InFlightDraftView | null) => void
  readonly pushDraftText: (runId: string, text: string) => void
  readonly pushStatus: (status: FrontendStatus) => void
  readonly pushComposer: (text: string, note: string) => void
  readonly close: () => void
}

/** A page's next frame; outside a page (a test, a worker), the next task. */
const frames = globalThis as {
  readonly requestAnimationFrame?: (f: () => void) => number
  readonly cancelAnimationFrame?: (id: number) => void
}
const nextFrame = Effect.callback<void>((resume) => {
  const { requestAnimationFrame: request, cancelAnimationFrame: cancel } = frames
  if (!request || !cancel) {
    const id = setTimeout(() => resume(Effect.void), 0)
    return Effect.sync(() => clearTimeout(id))
  }
  const id = request(() => resume(Effect.void))
  return Effect.sync(() => cancel(id))
})

const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b)

/** Single outbound seam: a value Structured Clone refuses (a host's reactive proxy) goes as its JSON. */
const postToPort = (port: MessagePort, msg: HostToGuestMessage): void => {
  try {
    port.postMessage(msg)
  } catch {
    port.postMessage(JSON.parse(JSON.stringify(msg)) as HostToGuestMessage)
  }
}

type SnapshotMessage = Extract<FrameMessage, { kind: "snapshot" }>

/**
 * The host of one view's frame.
 * Owns `MessageChannel`, `load` handshake, `Deferred` port readiness, `rAF`-coalesced outbound pump,
 * snapshot transition differ (`state:patch` / `theater:update` / the history delta), and a serialized command queue with
 * flush-before-ack. A `control` message (`tavern.stop()`) bypasses that queue: a stop waiting behind the command it
 * stops would never run. So does a read (`earlier`, `previewAct`): a command answers when its run ends, and paging
 * back or trying a move while the prose is written waits for none of it.
 */
export const mountFrontendHost = (iframe: FrontendFrame, handlers: FrontendHostHandlers): FrontendHostSession => {
  const scope = Effect.runSync(Scope.make())
  const readyPort = Effect.runSync(Deferred.make<MessagePort>())
  const pumpHandle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  const rpcFibers = Effect.runSync(FiberSet.make<void, never>().pipe(Scope.provide(scope)))
  const rpcGate = Semaphore.makeUnsafe(1)
  const window_ = handlers.history

  let closed = false
  /** The last snapshot the view was sent, as sent (its history the view's own, never the whole line). */
  let sentSnapshot: FrontendSnapshot | null = null
  /** The whole line up to the view's turn, as the last snapshot pushed carried it: what `earlier` reads. */
  let line: readonly CommittedTurnView[] = []
  /** The history the view holds once the queued messages reach it, and the revision it is at. */
  let held: readonly CommittedTurnView[] = []
  let heldAt = ""
  let pendingSnapshot: SnapshotMessage | null = null
  let dirtyStatus = false
  let dirtyDraft = false
  let dirtyText = false
  let dirtyComposer = false
  let pumpScheduled = false
  const draftOf = (d: FrontendSnapshot["draft"] | undefined) => (d ? { runId: d.runId, text: d.text } : null)
  /** Authoritative desired view state across snapshot, draft, draftText, status, composer, and resync. */
  let desiredDraft: InFlightDraftView | null | undefined = handlers.initialSnapshot?.draft
  let desiredStatus: FrontendStatus | undefined = handlers.initialSnapshot?.status
  let desiredComposer: { readonly text: string; readonly note: string } | undefined = handlers.initialSnapshot?.composer
  /** The draft's `{ runId, text }` baseline the view currently holds (updated on every snapshot/draft/delta sent). */
  let sentDraft: { runId: string; text: string } | null = draftOf(handlers.initialSnapshot?.draft)

  const materialize = (base: FrontendSnapshot): FrontendSnapshot => ({
    ...base,
    ...(desiredStatus !== undefined && { status: desiredStatus }),
    ...(desiredDraft !== undefined && { draft: desiredDraft }),
    ...(desiredComposer !== undefined && { composer: desiredComposer }),
  })

  /** The snapshot as the view is given it: the history window it declared (afresh), or what changed since what it
   *  holds (an update); none for a view with no history. */
  const fresh = (snapshot: FrontendSnapshot): FrontendSnapshot => {
    if (window_ === undefined) return snapshot
    held = historyWindow(snapshot.history ?? [], window_)
    heldAt = snapshot.revision
    return { ...snapshot, history: held }
  }
  const take = (snapshot: FrontendSnapshot) => {
    line = snapshot.history ?? []
    const { history: _, ...rest } = snapshot
    return rest
  }
  if (handlers.initialSnapshot) {
    sentSnapshot = fresh(handlers.initialSnapshot)
    take(handlers.initialSnapshot)
  }

  /** What changed since the last frame, as one message: the view never draws half of it. */
  const drainToPort = (port: MessagePort) => {
    const frame: FrameMessage[] = []
    if (pendingSnapshot) {
      const queued = pendingSnapshot
      pendingSnapshot = null
      const next = materialize(queued.snapshot)
      const msg: SnapshotMessage = { ...queued, snapshot: next }
      if (msg.reason === "update") {
        const prev = sentSnapshot
        if (prev && prev.theme.scheme !== next.theme.scheme) {
          frame.push({ kind: "theme:change", scheme: next.theme.scheme })
        }
        if (prev) {
          const patches = JsonPatch.get(prev.state as Schema.Json, next.state as Schema.Json)
          const events = next.turn?.events ?? []
          if (patches.length > 0 || !sameJson(prev.turn?.events ?? [], events)) {
            frame.push({
              kind: "state:patch",
              patches,
              before: prev.state,
              after: next.state,
              derived: next.derived,
              meta: next.meta,
              events,
            })
          }
          const was = prev.turn?.theaters ?? {}
          const now = next.turn?.theaters ?? {}
          for (const k of new Set([...Object.keys(was), ...Object.keys(now)])) {
            if (!sameJson(was[k], now[k])) frame.push({ kind: "theater:update", theaterId: k, value: now[k] })
          }
        }
      }
      sentSnapshot = next
      sentDraft = draftOf(next.draft)
      frame.push(msg)
    }
    if (dirtyStatus && desiredStatus !== undefined) {
      dirtyStatus = false
      frame.push({ kind: "status:change", status: desiredStatus })
    }
    if (dirtyDraft) {
      dirtyDraft = false
      const draft = desiredDraft ?? null
      sentDraft = draftOf(draft)
      frame.push({ kind: "draft", draft })
    }
    if (dirtyText) {
      dirtyText = false
      if (desiredDraft && sentDraft?.runId === desiredDraft.runId && sentDraft.text !== desiredDraft.text) {
        const text = desiredDraft.text
        const extendsPrev = text.startsWith(sentDraft.text)
        const delta = extendsPrev ? text.slice(sentDraft.text.length) : text
        sentDraft = { runId: desiredDraft.runId, text }
        frame.push({
          kind: "draft:delta",
          runId: desiredDraft.runId,
          delta,
          ...(!extendsPrev && { reset: true as const }),
        })
      }
    }
    if (dirtyComposer && desiredComposer !== undefined) {
      dirtyComposer = false
      frame.push({ kind: "composer:change", text: desiredComposer.text, note: desiredComposer.note })
    }
    if (frame.length) postToPort(port, frame.length === 1 ? frame[0] : { kind: "batch", messages: frame })
  }

  const schedulePump = () => {
    if (closed || pumpScheduled) return
    pumpScheduled = true
    const flushEffect = Effect.gen(function* () {
      const port = yield* Deferred.await(readyPort)
      yield* nextFrame
      yield* Effect.sync(() => {
        pumpScheduled = false
        if (!closed) drainToPort(port)
      })
    })
    Effect.runFork(FiberHandle.run(pumpHandle, flushEffect))
  }

  /** The view's history moved to `snapshot`'s line: what changed since what it holds, or none when that cannot be said
   *  (another thread) and the snapshot goes afresh. */
  const historyOf = (snapshot: FrontendSnapshot): HistoryDelta | "afresh" | undefined => {
    if (window_ === undefined) return undefined
    const d = historyDelta(held, snapshot.history ?? [], heldAt, snapshot.revision)
    if (!d) return "afresh"
    held = foldHistory(held, d)
    heldAt = snapshot.revision
    return d
  }

  /** Queues a snapshot transition; state/theme/theater diffing runs once per frame in `drainToPort`. */
  const enqueueSnapshotTransition = (reason: SnapshotReason, snapshot: FrontendSnapshot) => {
    desiredDraft = snapshot.draft
    desiredStatus = snapshot.status
    // A snapshot may predate the edit still waiting for this frame.
    if (!dirtyComposer && snapshot.composer !== undefined) desiredComposer = snapshot.composer
    dirtyText = false
    const prev = pendingSnapshot?.snapshot ?? sentSnapshot
    // a snapshot sent afresh and not yet delivered stays afresh: the view has nothing a delta could be taken from
    const afresh = pendingSnapshot && pendingSnapshot.reason !== "update" ? pendingSnapshot.reason : undefined
    const delta = reason === "update" && !afresh && prev ? historyOf(snapshot) : undefined
    if (reason !== "update" || afresh || delta === "afresh" || !prev) {
      const whole = fresh(snapshot)
      take(snapshot)
      pendingSnapshot = {
        kind: "snapshot",
        reason: reason !== "update" ? reason : (afresh ?? "resync"),
        snapshot: whole,
      }
      return schedulePump()
    }
    // an earlier update still queued folds into this one: its delta was taken from what the view held then
    const queued = pendingSnapshot?.history
    const history = delta && queued ? { ...delta, from: queued.from, ...merged(queued, delta) } : delta
    pendingSnapshot = {
      kind: "snapshot",
      reason: "update",
      snapshot: take(snapshot),
      ...(history && !(isEmptyDelta(history) && history.from === history.to) && { history }),
    }
    schedulePump()
  }

  const answerEarlier = (before: number, count: number): readonly CommittedTurnView[] => {
    const at = line.findIndex((e) => e.id === before)
    if (at <= 0 || held[0]?.id !== before) return []
    const entries = line.slice(Math.max(0, at - count), at)
    held = [...entries, ...held]
    return entries
  }

  const handleInbound = (port: MessagePort, raw: unknown) => {
    if (closed) return
    const decoded = decodeGuestMessage(raw)
    if (Option.isNone(decoded)) {
      handlers.onDiagnostic?.({
        kind: "contract-warn",
        viewId: handlers.viewId,
        code: "invalid-message",
        message: "invalid-message",
      })
      return
    }
    const msg = decoded.value
    switch (msg.kind) {
      case "ready":
        break
      case "resync":
        // the view's history is not where a delta was from: its window afresh, materialized from live desired state
        if (sentSnapshot && window_ !== undefined) {
          dirtyText = false
          pendingSnapshot = {
            kind: "snapshot",
            reason: "resync",
            snapshot: fresh({ ...(pendingSnapshot?.snapshot ?? sentSnapshot), history: line }),
          }
          schedulePump()
        }
        break
      case "control":
        handlers.onControl?.(msg.signal)
        break
      case "fill":
        handlers.onFill?.({ text: msg.text, note: msg.note })
        break
      case "lightbox":
        handlers.onLightbox?.(msg.catalog, msg.item)
        break
      case "diagnostic":
        handlers.onDiagnostic?.(msg.diagnostic)
        break
      case "rpc": {
        const call = msg.call
        const answer: Effect.Effect<RpcAnswer, RpcRefused> =
          call.method === "earlier"
            ? Effect.sync(() => ({ value: answerEarlier(call.before, call.count) }))
            : handlers.onRpc
              ? Effect.tryPromise({
                  try: (signal) => handlers.onRpc!(call, signal),
                  catch: (err) =>
                    err instanceof RpcRefused
                      ? err
                      : new RpcRefused({ message: err instanceof Error ? err.message : String(err) }),
                })
              : Effect.fail(new RpcRefused({ message: "rpc-unavailable" }))
        const ack = (m: Extract<HostToGuestMessage, { kind: "ack" }>) => {
          if (!closed) postToPort(port, m)
        }
        const answered = answer.pipe(
          Effect.match({
            onSuccess: ({ snapshot, value }) => {
              if (closed) return
              if (snapshot) enqueueSnapshotTransition("update", snapshot)
              // Flush-before-Ack: guarantee causal read-your-writes before guest Promise resolves.
              drainToPort(port)
              ack({
                kind: "ack",
                reqId: msg.reqId,
                ok: true,
                ...(value !== undefined && { value }),
              })
            },
            onFailure: (e) => {
              if (closed) return
              // refused stale: the story as it stands reaches the view first, then the refusal
              if (e.snapshot) {
                enqueueSnapshotTransition("update", e.snapshot)
                drainToPort(port)
              }
              ack({
                kind: "ack",
                reqId: msg.reqId,
                ok: false,
                error: e.message,
                ...(e.code !== undefined && { code: e.code }),
                ...(e.revision !== undefined && { revision: e.revision }),
              })
            },
          }),
        )
        const rpcEffect = (call.method === "command" ? rpcGate.withPermits(1)(answered) : answered).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              try {
                ack({ kind: "ack", reqId: msg.reqId, ok: false, error: "interrupted" })
              } catch {
                // port already closed
              }
            }),
          ),
        )
        Effect.runFork(FiberSet.run(rpcFibers, rpcEffect))
        break
      }
    }
  }

  const setup = Effect.acquireRelease(
    Effect.sync(() => {
      const channel = new MessageChannel()
      const { port1, port2 } = channel
      let transferred = false
      port1.onmessage = (ev) => handleInbound(port1, ev.data)
      port1.start()

      const passPort = () => {
        if (closed || transferred || !iframe.contentWindow) return
        transferred = true
        try {
          iframe.contentWindow.postMessage({ type: "__tavern_port__" }, "*", [port2])
          Effect.runSync(Deferred.succeed(readyPort, port1))
        } catch {
          transferred = false
        }
      }
      iframe.addEventListener("load", passPort)
      return { port1, passPort }
    }),
    ({ port1, passPort }) =>
      Effect.sync(() => {
        iframe.removeEventListener("load", passPort)
        port1.onmessage = null
        port1.close()
      }),
  )

  Effect.runSync(setup.pipe(Scope.provide(scope)))

  return {
    pushSnapshot: enqueueSnapshotTransition,
    pushDraft(draft) {
      desiredDraft = draft
      dirtyDraft = true
      dirtyText = false
      schedulePump()
    },
    pushDraftText(runId, text) {
      if (desiredDraft?.runId !== runId) return
      desiredDraft = { ...desiredDraft, text }
      dirtyText = true
      schedulePump()
    },
    pushStatus(status) {
      desiredStatus = status
      dirtyStatus = true
      schedulePump()
    },
    pushComposer(text, note) {
      desiredComposer = { text, note }
      dirtyComposer = true
      schedulePump()
    },
    close() {
      if (closed) return
      closed = true
      void Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}

/** Two deltas in a row as one: what the second drops or amends of the first's additions is folded into them. */
const merged = (a: HistoryDelta, b: HistoryDelta): Pick<HistoryDelta, "dropped" | "amended" | "added" | "to"> => {
  const added = new Set(a.added.map((e) => e.id))
  const keptAdded = foldHistory(a.added, {
    dropped: b.dropped,
    amended: b.amended.filter((e) => added.has(e.id)),
    added: [],
  })
  const amended = new Map(a.amended.map((e) => [e.id, e]))
  for (const e of b.amended) if (!added.has(e.id)) amended.set(e.id, e)
  const dropped = [...a.dropped, ...b.dropped.filter((id) => !added.has(id))]
  for (const id of dropped) amended.delete(id)
  return { to: b.to, dropped, amended: [...amended.values()], added: [...keptAdded, ...b.added] }
}
