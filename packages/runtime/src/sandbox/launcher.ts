import { startGuest } from "./guest.ts"
import type { GuestEvent, Reply, Start } from "./policy.ts"

export interface Port {
  reply(value: Reply): void
  close(): void
}
export interface WorkerStart {
  request: Start
  bytes: Uint8Array<ArrayBuffer>
  stop?: Int32Array<SharedArrayBuffer>
}
export type WorkerRequest = { kind: "start"; data: WorkerStart } | { kind: "reply"; value: Reply }

export function launch(
  wasm: WebAssembly.Module,
  bytes: Uint8Array<ArrayBuffer>,
  request: Start,
  post: (event: GuestEvent) => void,
  makeWorker?: () => Worker,
  inline = false,
): Port {
  if (inline || (!makeWorker && typeof Worker === "undefined")) {
    let closed = false
    let guest: ReturnType<typeof startGuest> | undefined
    queueMicrotask(() => {
      if (!closed)
        guest = startGuest(
          wasm,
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
  const worker = makeWorker ? makeWorker() : new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
  const close = () => {
    if (stop) Atomics.store(stop, 0, 1)
    worker.terminate()
    if ("unref" in worker && typeof worker.unref === "function") worker.unref()
  }
  worker.onmessage = (e: MessageEvent<GuestEvent>) => post(e.data)
  worker.onerror = (e) => post({ kind: "error", message: e.message || "Sandbox worker failed" })
  worker.onmessageerror = () => post({ kind: "error", message: "Invalid sandbox worker message" })
  try {
    worker.postMessage({ kind: "start", data: { bytes, stop, request } } satisfies WorkerRequest)
  } catch (cause) {
    close()
    throw cause
  }
  return { close, reply: (value) => worker.postMessage({ kind: "reply", value } satisfies WorkerRequest) }
}
