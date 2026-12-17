import {
  decodeGuestMessage,
  type FrontendControlSignal,
  type FrontendDiagnostic,
  type FrontendRpcCall,
  type FrontendSnapshot,
  type FrontendStatus,
  type HostToGuestMessage,
} from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { FieldMeta, JsonPatchOp } from "@effect-tavern/runtime/src/state.ts"
import { Deferred, Effect, Exit, FiberHandle, FiberSet, JsonPatch, Option, Scope, Semaphore, type Schema } from "effect"

export interface FrontendHostHandlers {
  readonly viewId: string
  readonly initialSnapshot?: FrontendSnapshot
  /** An inline frame's content size: `anchorOffsetTop` when the player's press in it caused the change. */
  readonly onSize?: (size: {
    readonly height: number
    readonly width: number
    readonly anchorOffsetTop?: number
  }) => void
  /** A control signal, handled the moment it arrives: never queued behind an `rpc` in flight. */
  readonly onControl?: (signal: FrontendControlSignal) => void
  readonly onFill?: (payload: { readonly text?: string; readonly note?: string }) => void
  readonly onLightbox?: (catalog: string, item: string) => void
  readonly onRpc?: (call: FrontendRpcCall, signal: AbortSignal) => Promise<FrontendSnapshot | undefined>
  readonly onDiagnostic?: (diagnostic: FrontendDiagnostic) => void
}

export interface FrontendHostSession {
  readonly pushSnapshot: (
    reason: "init" | "update" | "checkout",
    snapshot: FrontendSnapshot,
    tokensCss?: string,
  ) => void
  readonly pushProseDelta: (delta: string, prose: string, turnNumber: number) => void
  readonly pushStatus: (status: FrontendStatus) => void
  readonly pushStatePatch: (payload: {
    readonly patches: readonly JsonPatchOp[]
    readonly before: unknown
    readonly after: unknown
    readonly derived: Readonly<Record<string, unknown>>
    readonly meta: Readonly<Record<string, FieldMeta>>
    readonly events: readonly string[]
  }) => void
  readonly pushTheater: (theaterId: string, value: unknown) => void
  readonly pushTheme: (scheme: "light" | "dark", tokensCss: string) => void
  readonly pushComposer: (text: string, note: string) => void
  readonly close: () => void
}

const nextFrame = Effect.callback<void>((resume) => {
  if (typeof requestAnimationFrame !== "function") {
    const id = setTimeout(() => resume(Effect.void), 0)
    return Effect.sync(() => clearTimeout(id))
  }
  const id = requestAnimationFrame(() => resume(Effect.void))
  return Effect.sync(() => cancelAnimationFrame(id))
})

const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b)

/** Single outbound seam: immune to Solid store / projection Proxy objects that fail Structured Clone. */
const postToPort = (port: MessagePort, msg: HostToGuestMessage): void => {
  try {
    port.postMessage(msg)
  } catch {
    port.postMessage(JSON.parse(JSON.stringify(msg)) as HostToGuestMessage)
  }
}

/**
 * Scoped Effect v4 host controller for a single sandboxed `<iframe>`.
 * Owns `MessageChannel`, `load` handshake, `Deferred` port readiness, `rAF`-coalesced outbound pump,
 * snapshot transition differ (`state:patch` / `theater:update`), and a serialized RPC queue with flush-before-ack.
 * A `control` message (`tavern.stop()`) bypasses that queue: a stop waiting behind the `send` it stops would never run.
 */
export const mountFrontendHost = (iframe: HTMLIFrameElement, handlers: FrontendHostHandlers): FrontendHostSession => {
  const scope = Effect.runSync(Scope.make())
  const readyPort = Effect.runSync(Deferred.make<MessagePort>())
  const pumpHandle = Effect.runSync(FiberHandle.make<void, never>().pipe(Scope.provide(scope)))
  const rpcFibers = Effect.runSync(FiberSet.make<void, never>().pipe(Scope.provide(scope)))
  const rpcGate = Semaphore.makeUnsafe(1)

  let closed = false
  let sentSnapshot: FrontendSnapshot | null = handlers.initialSnapshot ?? null
  let pendingSnapshot: Extract<HostToGuestMessage, { kind: "snapshot" }> | null = null
  let pendingProse: Extract<HostToGuestMessage, { kind: "prose:delta" }> | null = null
  let pendingStatus: Extract<HostToGuestMessage, { kind: "status:change" }> | null = null
  let pendingStatePatch: Extract<HostToGuestMessage, { kind: "state:patch" }> | null = null
  let pendingTheme: Extract<HostToGuestMessage, { kind: "theme:change" }> | null = null
  let pendingComposer: Extract<HostToGuestMessage, { kind: "composer:change" }> | null = null
  const pendingTheaters = new Map<string, unknown>()
  let pumpScheduled = false

  const drainToPort = (port: MessagePort) => {
    if (pendingSnapshot?.reason === "checkout") {
      const msg = pendingSnapshot
      pendingSnapshot = null
      pendingProse = null
      pendingStatus = null
      pendingStatePatch = null
      pendingTheaters.clear()
      sentSnapshot = msg.snapshot
      postToPort(port, msg)
    }
    if (pendingTheme) {
      const msg = pendingTheme
      pendingTheme = null
      postToPort(port, msg)
    }
    if (pendingStatus) {
      const msg = pendingStatus
      pendingStatus = null
      postToPort(port, msg)
    }
    if (pendingStatePatch) {
      const msg = pendingStatePatch
      pendingStatePatch = null
      postToPort(port, msg)
    }
    if (pendingTheaters.size) {
      for (const [theaterId, value] of pendingTheaters) {
        postToPort(port, { kind: "theater:update", theaterId, value })
      }
      pendingTheaters.clear()
    }
    if (pendingSnapshot) {
      const msg = pendingSnapshot
      pendingSnapshot = null
      sentSnapshot = msg.snapshot
      postToPort(port, msg)
    }
    if (pendingProse) {
      const msg = pendingProse
      pendingProse = null
      postToPort(port, msg)
    }
    if (pendingComposer) {
      const msg = pendingComposer
      pendingComposer = null
      postToPort(port, msg)
    }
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

  /** Diffs against the last actually-sent snapshot so same-frame coalesced updates never drop intermediate patches. */
  const enqueueSnapshotTransition = (
    reason: "init" | "update" | "checkout",
    snapshot: FrontendSnapshot,
    tokensCss?: string,
  ) => {
    const prev = sentSnapshot
    if (reason === "update" && prev) {
      const patches = JsonPatch.get(prev.state as Schema.Json, snapshot.state as Schema.Json)
      if (patches.length > 0 || !sameJson(prev.turn.events, snapshot.turn.events)) {
        pendingStatePatch = {
          kind: "state:patch",
          patches,
          before: prev.state,
          after: snapshot.state,
          derived: snapshot.derived,
          meta: snapshot.meta,
          events: snapshot.turn.events,
        }
      } else {
        pendingStatePatch = null
      }
      pendingTheaters.clear()
      const prevTheaters = prev.theaters
      const nextTheaters = snapshot.theaters
      const keys = new Set([...Object.keys(prevTheaters), ...Object.keys(nextTheaters)])
      for (const k of keys) {
        if (!sameJson(prevTheaters[k], nextTheaters[k])) {
          pendingTheaters.set(k, nextTheaters[k])
        }
      }
    }
    pendingSnapshot = { kind: "snapshot", reason, snapshot, ...(tokensCss !== undefined ? { tokensCss } : {}) }
    schedulePump()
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
        if (msg.height >= 0) handlers.onSize?.({ height: msg.height, width: msg.width })
        break
      case "resize":
        if (msg.height >= 0)
          handlers.onSize?.({
            height: msg.height,
            width: msg.width,
            ...(msg.userInitiated && msg.anchorOffsetTop !== undefined ? { anchorOffsetTop: msg.anchorOffsetTop } : {}),
          })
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
        const rpcEffect = rpcGate
          .withPermits(1)(
            Effect.suspend(() => {
              if (!handlers.onRpc) {
                return Effect.sync(() => {
                  if (closed) return
                  postToPort(port, {
                    kind: "ack",
                    reqId: msg.reqId,
                    ok: false,
                    error: "rpc-unavailable",
                  })
                })
              }
              return Effect.tryPromise({
                try: (signal) => handlers.onRpc!(msg.call, signal),
                catch: (err) => (err instanceof Error ? err.message : String(err)),
              }).pipe(
                Effect.match({
                  onSuccess: (snapshot) => {
                    if (closed) return
                    try {
                      if (snapshot) enqueueSnapshotTransition("update", snapshot)
                      // Flush-before-Ack: guarantee causal read-your-writes before guest Promise resolves.
                      drainToPort(port)
                      const ackSnap = snapshot ?? sentSnapshot ?? undefined
                      postToPort(port, {
                        kind: "ack",
                        reqId: msg.reqId,
                        ok: true,
                        ...(ackSnap ? { snapshot: ackSnap } : {}),
                      })
                    } catch (err) {
                      const message = err instanceof Error ? err.message : String(err)
                      postToPort(port, {
                        kind: "ack",
                        reqId: msg.reqId,
                        ok: false,
                        error: message,
                      })
                    }
                  },
                  onFailure: (error) => {
                    if (closed) return
                    postToPort(port, {
                      kind: "ack",
                      reqId: msg.reqId,
                      ok: false,
                      error,
                    })
                  },
                }),
              )
            }),
          )
          .pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (closed) return
                try {
                  postToPort(port, {
                    kind: "ack",
                    reqId: msg.reqId,
                    ok: false,
                    error: "interrupted",
                  })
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

      const handoff = () => {
        if (closed || transferred || !iframe.contentWindow) return
        transferred = true
        try {
          iframe.contentWindow.postMessage({ type: "__tavern_port__" }, "*", [port2])
          Effect.runSync(Deferred.succeed(readyPort, port1))
        } catch {
          transferred = false
        }
      }
      iframe.addEventListener("load", handoff)
      return { port1, handoff }
    }),
    ({ port1, handoff }) =>
      Effect.sync(() => {
        iframe.removeEventListener("load", handoff)
        port1.onmessage = null
        port1.close()
      }),
  )

  Effect.runSync(setup.pipe(Scope.provide(scope)))

  return {
    pushSnapshot: enqueueSnapshotTransition,
    pushProseDelta(delta, prose, turnNumber) {
      if (pendingProse && pendingProse.turnNumber === turnNumber) {
        pendingProse = { kind: "prose:delta", delta: pendingProse.delta + delta, prose, turnNumber }
      } else {
        pendingProse = { kind: "prose:delta", delta, prose, turnNumber }
      }
      schedulePump()
    },
    pushStatus(status) {
      pendingStatus = { kind: "status:change", status }
      schedulePump()
    },
    pushStatePatch(payload) {
      pendingStatePatch = { kind: "state:patch", ...payload }
      schedulePump()
    },
    pushTheater(theaterId, value) {
      pendingTheaters.set(theaterId, value)
      schedulePump()
    },
    pushTheme(scheme, tokensCss) {
      pendingTheme = { kind: "theme:change", scheme, tokensCss }
      schedulePump()
    },
    pushComposer(text, note) {
      pendingComposer = { kind: "composer:change", text, note }
      schedulePump()
    },
    close() {
      if (closed) return
      closed = true
      void Effect.runPromise(Scope.close(scope, Exit.void))
    },
  }
}

// ───────── Shared Single IntersectionObserver Viewport Pool & Height Cache ─────────

const callbacks = new WeakMap<Element, (inView: boolean) => void>()
let sharedObserver: IntersectionObserver | null = null

const getSharedObserver = (): IntersectionObserver | null => {
  if (typeof IntersectionObserver !== "function") return null
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          callbacks.get(entry.target)?.(entry.isIntersecting)
        }
      },
      { rootMargin: "600px 0px" },
    )
  }
  return sharedObserver
}

/** Observes visibility of a historical `turn`/`past` view slot via the single shared `IntersectionObserver`. */
export const observeViewport = (el: Element, onChange: (inView: boolean) => void): (() => void) => {
  const obs = getSharedObserver()
  if (!obs) {
    onChange(true)
    return () => {}
  }
  callbacks.set(el, onChange)
  obs.observe(el)
  return () => {
    obs.unobserve(el)
    callbacks.delete(el)
  }
}

/** Reports an element's width through one shared `ResizeObserver` (a historical view slot's, for its height cache). */
const widthCallbacks = new WeakMap<Element, (width: number) => void>()
let widthObserver: ResizeObserver | null = null

export const observeWidth = (el: Element, onChange: (width: number) => void): (() => void) => {
  if (typeof ResizeObserver !== "function") return () => {}
  widthObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) widthCallbacks.get(entry.target)?.(entry.contentRect.width)
  })
  widthCallbacks.set(el, onChange)
  widthObserver.observe(el)
  return () => {
    widthObserver?.unobserve(el)
    widthCallbacks.delete(el)
  }
}

const MAX_HEIGHT_CACHE = 2000
/** A view's measured heights (`${storyKey}:${nodeId}:${viewId}`) by 16px width bucket, the latest last; least recently
 *  measured views go first. Text wraps by width, so a rotated phone or a moved sidebar reads the height measured at its
 *  own width, and a width not measured yet reads the latest one, the nearest guess until the view mounts there. */
const heightCache = new Map<string, Map<number, number>>()
const widthBucket = (width: number): number => Math.round(width / 16)

export const getCachedViewHeight = (key: string, width: number): number | undefined => {
  const byWidth = heightCache.get(key)
  if (!byWidth) return undefined
  return byWidth.get(widthBucket(width)) ?? [...byWidth.values()].at(-1)
}

export const setCachedViewHeight = (key: string, width: number, height: number): void => {
  if (height <= 0) return
  let byWidth = heightCache.get(key)
  if (byWidth) heightCache.delete(key)
  else {
    if (heightCache.size >= MAX_HEIGHT_CACHE) {
      const oldest = heightCache.keys().next().value
      if (oldest !== undefined) heightCache.delete(oldest)
    }
    byWidth = new Map()
  }
  heightCache.set(key, byWidth)
  const bucket = widthBucket(width)
  byWidth.delete(bucket)
  byWidth.set(bucket, height)
}

/** The reader's hold on a pressed point (App.tsx sets it while the reader is mounted): called as a view's resize that
 *  the player's press caused lands, it keeps the point `offsetTop` below `frame`'s top where it is on screen. */
export const readerAnchor = { hold: (_frame: Element, _offsetTop: number): void => {} }
