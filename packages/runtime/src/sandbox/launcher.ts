import { Deferred, Effect, Exit, Schema, Semaphore } from "effect"
import type { Realm } from "./realm.ts"
import { startGuest } from "./guest.ts"
import { messageOf, type GuestEvent, type Reply, type Start } from "./policy.ts"

export interface Port {
  readonly reply: (value: Reply) => void
}
export interface WorkerStart {
  request: Start
  image: Realm
  stop?: Int32Array<SharedArrayBuffer>
}
export type WorkerRequest = { kind: "start"; data: WorkerStart } | { kind: "reply"; value: Reply }

class WorkerStartError extends Schema.TaggedError<WorkerStartError>()("tavern/SandboxWorkerError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
}) {}

const workerSlots = Semaphore.makeUnsafe(2)

export const withPort = <A, E>(
  image: Realm,
  request: Start,
  post: (event: GuestEvent) => void,
  makeWorker: (() => Worker) | undefined,
  use: (port: Port) => Effect.Effect<A, E>,
): Effect.Effect<A, E | WorkerStartError> => {
  if (!makeWorker) {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        let closed = false
        let guest: ReturnType<typeof startGuest> | undefined
        queueMicrotask(() => {
          if (!closed)
            guest = startGuest(
              image,
              request,
              (e) =>
                queueMicrotask(() => {
                  if (!closed) post(e)
                }),
              () => closed,
            )
        })
        return {
          reply: (value: Reply) => {
            if (!closed) guest?.reply(value)
          },
          close: () => {
            closed = true
            guest?.close()
          },
        }
      }),
      use,
      (port) => Effect.sync(() => port.close()),
    )
  }

  return workerSlots.withPermits(1)(
    Effect.suspend(() => {
      // A Bun worker in WASM cannot receive a stop message. The VM polls the shared
      // bit; in a non-isolated browser the host can directly terminate its Web Worker.
      const stop = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : undefined
      const closed = Deferred.makeUnsafe<void>()
      let terminating = false
      return Effect.acquireUseRelease(
        Effect.try({
          try: () => {
            const instance = makeWorker()
            try {
              instance.addEventListener(
                "close",
                () => {
                  Deferred.doneUnsafe(closed, Exit.void)
                  if (!terminating) post({ kind: "error", message: "Sandbox worker closed" })
                },
                { once: true },
              )
              instance.onmessage = (e: { readonly data: GuestEvent }) => {
                if (!terminating) post(e.data)
              }
              instance.onerror = (e) => {
                if (!terminating) post({ kind: "error", message: e.message || "Sandbox worker failed" })
              }
              instance.onmessageerror = () => {
                if (!terminating) post({ kind: "error", message: "Invalid sandbox worker message" })
              }
              instance.postMessage({ kind: "start", data: { image, request, stop } } satisfies WorkerRequest)
              return instance
            } catch (cause) {
              terminating = true
              instance.terminate()
              throw cause
            }
          },
          catch: (cause) => new WorkerStartError({ message: messageOf(cause), cause }),
        }),
        (worker) =>
          use({
            reply: (value: Reply) => {
              if (terminating) return
              worker.postMessage({ kind: "reply", value } satisfies WorkerRequest)
            },
          }),
        (instance) =>
          Effect.gen(function* () {
            terminating = true
            if (stop) Atomics.store(stop, 0, 1)
            instance.terminate()
            // Bun acknowledges actual termination with `close`; Web Workers have no exit event.
            if ("unref" in instance) yield* Deferred.await(closed).pipe(Effect.timeoutOption(1000))
          }),
      )
    }),
  )
}
