// The page's side of the desktop loopback (loopback.go, loopback_bridge.go): an outside agent's request to
// http://127.0.0.1:<port>/mcp, let in by Go, arrives on the inbox the page opens once (Host.ServeLoopback), runs through
// the server's own handler as the client's requests do, and goes back by a call of the page's own
// (Host.AnswerLoopback): the head as soon as the handler answers, the body as it streams, so an event stream or a
// stream held open reaches the agent as it is written. Either side may give up: Go's cancel (the agent left) aborts the
// handler's request and stops the stream; a stream that fails, or Go refusing more of it, aborts the answer's call,
// which cuts the response short. Every request is marked as one from outside (server outside.ts).
import { VIA_HEADER, VIA_LOOPBACK } from "../../server/src/outside.ts"
import { fromBase64, toBase64 } from "./base64.ts"

/** Go's LoopbackMessage: a request for the page to run, or the cancel of one. */
export type LoopbackMessage =
  | { kind: "request"; id: string; method: string; target: string; headers?: [string, string][]; body?: string }
  | { kind: "cancel"; id: string }
type Head = { status: number; headers: [string, string][] }
type Wire = (r: Request) => Promise<Response>
/** MyGo's runtime in the page, as far as the loopback uses it. */
export type LoopbackRuntime = {
  call(method: string, ...args: unknown[]): Promise<unknown>
  callWith(method: string, args: unknown[], options?: { signal?: AbortSignal }): Promise<unknown>
  channel<T>(onmessage?: (value: T) => void): unknown
  source<T>(): { send(value: T): Promise<void>; close(): void }
}

const failure = (status: number, text: string): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } })

/** Open the page's inbox and run what arrives on it with `wire` (the server's handler, once it is up), as addressed at
 *  `base` (the page's own address). Settles when Go closes the inbox: at once where the app has no loopback. */
export const serveLoopback = (mygo: LoopbackRuntime, wire: () => Promise<Wire>, base: string): Promise<void> => {
  const live = new Map<string, AbortController>()

  const answer = async (id: string, ac: AbortController, response: Response) => {
    const body = mygo.source<string>()
    const head: Head = { status: response.status, headers: [...response.headers] }
    // Go refusing the answer (its client gone) settles the call: the handler has no one to answer any more
    const call = mygo.callWith("Host.AnswerLoopback", [id, head, body], { signal: ac.signal })
    call.catch(() => ac.abort())
    if (response.body) {
      const reader = response.body.getReader()
      const stop = () => void reader.cancel().catch(() => {})
      ac.signal.addEventListener("abort", stop, { once: true })
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done || ac.signal.aborted) break
          if (value.byteLength) await body.send(toBase64(value))
        }
      } finally {
        ac.signal.removeEventListener("abort", stop)
      }
    }
    // an abort is never closed as if whole: the call's own abort cuts the response short
    if (ac.signal.aborted) return
    body.close()
    await call
  }

  const run = async (m: Extract<LoopbackMessage, { kind: "request" }>) => {
    const ac = new AbortController()
    live.set(m.id, ac)
    let response: Response | undefined
    try {
      const headers = new Headers(m.headers)
      headers.set(VIA_HEADER, VIA_LOOPBACK)
      try {
        const handler = await wire()
        const request = new Request(new URL(m.target, base), {
          method: m.method,
          headers,
          signal: ac.signal,
          ...(m.body && { body: fromBase64(m.body) }),
        })
        response = await handler(request)
      } catch (e) {
        if (ac.signal.aborted) return
        // the server would not start (its library), or its handler threw: the agent is told, in words
        response = failure(503, `Effect Tavern could not answer: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (ac.signal.aborted) return void response.body?.cancel().catch(() => {})
      await answer(m.id, ac, response)
    } catch {
      ac.abort()
    } finally {
      live.delete(m.id)
    }
  }

  const inbox = mygo.channel<LoopbackMessage>((m) => {
    if (m.kind === "cancel") live.get(m.id)?.abort()
    else void run(m)
  })
  return mygo.call("Host.ServeLoopback", inbox).then(
    () => {},
    () => {},
  )
}
