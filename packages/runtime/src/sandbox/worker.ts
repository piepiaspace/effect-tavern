import { startGuest } from "./guest.ts"
import type { WorkerRequest } from "./launcher.ts"
import { messageOf, type GuestEvent } from "./policy.ts"

let guest: ReturnType<typeof startGuest> | undefined
const post = (event: GuestEvent) => globalThis.postMessage(event)
globalThis.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  try {
    if (event.data.kind === "reply") return guest?.reply(event.data.value)
    const { bytes, request, stop } = event.data.data
    const wasm = await WebAssembly.compile(bytes)
    guest = startGuest(wasm, request, post, () => !!stop && Atomics.load(stop, 0) !== 0)
  } catch (cause) {
    post({ kind: "error", message: messageOf(cause) })
  }
}
