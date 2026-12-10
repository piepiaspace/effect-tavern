import { Effect, Semaphore } from "effect"
import type { Realm } from "./realm.ts"
import { startGuest } from "./guest.ts"
import { messageOf, type GuestEvent, type Reply, type Start } from "./policy.ts"

export interface Port {
  reply(value: Reply): void
  close(): void
}
export interface WorkerStart {
  request: Start
  image: Realm
  stop?: Int32Array<SharedArrayBuffer>
}
export type WorkerRequest = { kind: "start"; data: WorkerStart } | { kind: "reply"; value: Reply }

const workerSlots = Semaphore.makeUnsafe(2)
export function launch(
  image: Realm,
  request: Start,
  post: (event: GuestEvent) => void,
  makeWorker?: () => Worker,
): Port {
  if (!makeWorker) {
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
      reply: (value) => {
        if (!closed) guest?.reply(value)
      },
      close: () => {
        closed = true
        guest?.close()
      },
    }
  }
  // A Bun worker in WASM cannot receive a stop message. The VM polls the shared
  // bit; in a non-isolated browser the host can directly terminate its Web Worker.
  const stop = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : undefined
  const controller = new AbortController()
  let worker: Worker | undefined
  let ownsSlot = false
  const release = () => {
    if (ownsSlot) {
      ownsSlot = false
      Effect.runSync(workerSlots.release(1))
    }
  }
  const close = () => {
    controller.abort()
    if (stop) Atomics.store(stop, 0, 1)
    if (worker) {
      worker.terminate()
      // Bun acknowledges actual termination with close. Web Workers have no exit event.
      if (!("unref" in worker)) release()
    }
  }
  void Effect.runPromise(workerSlots.take(1), { signal: controller.signal }).then(
    () => {
      ownsSlot = true
      if (controller.signal.aborted) return release()
      try {
        worker = makeWorker()
        worker.addEventListener("close", () => {
          release()
          if (!controller.signal.aborted) post({ kind: "error", message: "Sandbox worker closed" })
        })
        worker.onmessage = (e: MessageEvent<GuestEvent>) => post(e.data)
        worker.onerror = (e) => post({ kind: "error", message: e.message || "Sandbox worker failed" })
        worker.onmessageerror = () => post({ kind: "error", message: "Invalid sandbox worker message" })
        worker.postMessage({ kind: "start", data: { image, request, stop } } satisfies WorkerRequest)
      } catch (cause) {
        if (worker) close()
        else release()
        post({ kind: "error", message: messageOf(cause) })
      }
    },
    (cause) => {
      if (!controller.signal.aborted) post({ kind: "error", message: messageOf(cause) })
    },
  )
  return { close, reply: (value) => worker?.postMessage({ kind: "reply", value } satisfies WorkerRequest) }
}
