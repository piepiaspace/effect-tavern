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
  | {
      kind: "request"
      id: string
      method: string
      target: string
      headers?: [string, string][]
      bodyText?: string
      body?: string
    }
  | { kind: "cancel"; id: string }

export type LoopbackHead = {
  status: number
  headers: [string, string][]
  inline?: boolean
  bodyText?: string
  body?: string
}

type Wire = (r: Request) => Promise<Response>
/** MyGo's runtime in the page, as far as the loopback uses it. */
export type LoopbackRuntime = {
  call(method: string, ...args: unknown[]): Promise<unknown>
  callWith(method: string, args: unknown[], options?: { signal?: AbortSignal }): Promise<unknown>
  channel<T>(onmessage?: (value: T) => void): unknown
  source<T>(): { send(value: T): Promise<void>; close(): void }
}

const INLINE_LIMIT = 2 * 1024 * 1024
const PENDING = Symbol("pending")
const fatalDecoder = new TextDecoder("utf-8", { fatal: true })
const utf8Encoder = new TextEncoder()

const mediaType = (contentType: string | null): string => (contentType ?? "").split(";", 1)[0].trim().toLowerCase()

const isEventStream = (contentType: string | null): boolean => mediaType(contentType) === "text/event-stream"

const isTextContent = (contentType: string | null): boolean => {
  const media = mediaType(contentType)
  return (
    media === "" ||
    media.startsWith("text/") ||
    media === "application/json" ||
    media.endsWith("+json") ||
    media === "application/yaml" ||
    media === "application/javascript"
  )
}

const microticks = (): Promise<typeof PENDING> =>
  new Promise((resolve) => queueMicrotask(() => queueMicrotask(() => resolve(PENDING))))

const failure = (status: number, text: string): Response =>
  new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } })

/** Open the page's inbox and run what arrives on it with `wire` (the server's handler, once it is up), as addressed at
 *  `base` (the page's own address). Settles when Go closes the inbox: at once where the app has no loopback. */
export const serveLoopback = (mygo: LoopbackRuntime, wire: () => Promise<Wire>, base: string): Promise<void> => {
  const live = new Map<string, AbortController>()

  const inlineAnswer = async (
    id: string,
    ac: AbortController,
    head: LoopbackHead,
    contentType: string | null,
    bytes?: Uint8Array,
  ) => {
    const payload: LoopbackHead = { ...head, inline: true }
    if (bytes && bytes.byteLength > 0) {
      let asText = false
      if (isTextContent(contentType)) {
        try {
          payload.bodyText = fatalDecoder.decode(bytes)
          asText = true
        } catch {
          // Non-UTF-8 bytes: fall back to base64 binary encoding.
        }
      }
      if (!asText) payload.body = toBase64(bytes)
    }
    const call = mygo.callWith("Host.AnswerLoopbackInline", [id, payload], { signal: ac.signal })
    call.catch(() => ac.abort())
    await call
  }

  const streamAnswer = async (
    id: string,
    ac: AbortController,
    head: LoopbackHead,
    reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>,
    firstChunk?: Uint8Array,
    firstPending?: ReturnType<ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>["read"]>,
  ) => {
    const body = mygo.source<string>()
    // Go refusing the answer (its client gone) settles the call: the handler has no one to answer any more
    const call = mygo.callWith("Host.AnswerLoopback", [id, head, body], { signal: ac.signal })
    call.catch(() => ac.abort())
    const stop = () => void reader.cancel().catch(() => {})
    ac.signal.addEventListener("abort", stop, { once: true })
    try {
      if (firstChunk && firstChunk.byteLength && !ac.signal.aborted) await body.send(toBase64(firstChunk))
      let pending = firstPending
      for (;;) {
        const { done, value } = pending ? await pending : await reader.read()
        pending = undefined
        if (done || ac.signal.aborted) break
        if (value.byteLength) await body.send(toBase64(value))
      }
    } finally {
      ac.signal.removeEventListener("abort", stop)
    }
    // an abort is never closed as if whole: the call's own abort cuts the response short
    if (ac.signal.aborted) return
    body.close()
    await call
  }

  const answer = async (id: string, ac: AbortController, response: Response, onHeadSent: () => void) => {
    const head: LoopbackHead = { status: response.status, headers: [...response.headers] }
    const contentType = response.headers.get("content-type")
    if (!response.body) {
      if (isEventStream(contentType)) {
        const body = mygo.source<string>()
        onHeadSent()
        const call = mygo.callWith("Host.AnswerLoopback", [id, head, body], { signal: ac.signal })
        call.catch(() => ac.abort())
        if (ac.signal.aborted) return
        body.close()
        await call
        return
      }
      onHeadSent()
      await inlineAnswer(id, ac, head, contentType)
      return
    }
    const reader = response.body.getReader()
    if (isEventStream(contentType)) {
      onHeadSent()
      await streamAnswer(id, ac, head, reader)
      return
    }
    type ReadResult = Awaited<ReturnType<typeof reader.read>>
    // Probe whether a non-SSE body is already buffered without blocking open streams.
    let first: typeof PENDING | ReadResult
    let firstRead: ReturnType<typeof reader.read>
    try {
      firstRead = reader.read()
      first = await Promise.race([firstRead, microticks()])
    } catch (e) {
      void reader.cancel().catch(() => {})
      throw e
    }
    if (ac.signal.aborted) {
      firstRead.catch(() => {})
      void reader.cancel().catch(() => {})
      return
    }
    if (first === PENDING) {
      onHeadSent()
      await streamAnswer(id, ac, head, reader, undefined, firstRead)
      return
    }
    if (first.done) {
      onHeadSent()
      await inlineAnswer(id, ac, head, contentType)
      return
    }
    if (first.value.byteLength <= INLINE_LIMIT) {
      let second: typeof PENDING | ReadResult
      let secondRead: ReturnType<typeof reader.read>
      try {
        secondRead = reader.read()
        second = await Promise.race([secondRead, microticks()])
      } catch (e) {
        void reader.cancel().catch(() => {})
        throw e
      }
      if (ac.signal.aborted) {
        secondRead.catch(() => {})
        void reader.cancel().catch(() => {})
        return
      }
      if (second === PENDING) {
        onHeadSent()
        await streamAnswer(id, ac, head, reader, first.value, secondRead)
        return
      }
      if (second.done) {
        onHeadSent()
        await inlineAnswer(id, ac, head, contentType, first.value)
        return
      }
      const combined = new Uint8Array(first.value.byteLength + second.value.byteLength)
      combined.set(first.value, 0)
      combined.set(second.value, first.value.byteLength)
      onHeadSent()
      await streamAnswer(id, ac, head, reader, combined)
      return
    }
    onHeadSent()
    await streamAnswer(id, ac, head, reader, first.value)
  }

  const run = async (m: Extract<LoopbackMessage, { kind: "request" }>) => {
    const ac = new AbortController()
    live.set(m.id, ac)
    let response: Response | undefined
    let headSent = false
    try {
      const headers = new Headers(m.headers)
      headers.set(VIA_HEADER, VIA_LOOPBACK)
      try {
        const handler = await wire()
        const body = m.bodyText ? m.bodyText : m.body ? fromBase64(m.body) : undefined
        const request = new Request(new URL(m.target, base), {
          method: m.method,
          headers,
          signal: ac.signal,
          ...(body !== undefined && { body }),
        })
        response = await handler(request)
      } catch (e) {
        if (ac.signal.aborted) return
        // the server would not start (its library), or its handler threw: the agent is told, in words
        response = failure(503, `Effect Tavern could not answer: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (ac.signal.aborted) return void response.body?.cancel().catch(() => {})
      await answer(m.id, ac, response, () => {
        headSent = true
      })
    } catch (e) {
      if (!headSent && !ac.signal.aborted) {
        const msg = `Effect Tavern could not read the response body: ${e instanceof Error ? e.message : String(e)}`
        await inlineAnswer(
          m.id,
          ac,
          { status: 502, headers: [["content-type", "text/plain; charset=utf-8"]] },
          "text/plain; charset=utf-8",
          utf8Encoder.encode(msg),
        ).catch(() => {})
      }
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
