// Request body limiting, zero-copy pre-read handoff for raw uploads, and backpressured SSE streaming for `serve.ts`.
import { TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import { Duration, Effect, Fiber, Schedule, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { Refused } from "./errors.ts"
import type { PublicEvent } from "./library.ts"

/** A request's body as bytes, up to `limit` bytes: 1 MB for what is a setting or an action, the card ceiling
 *  (`CARD_BYTES`) on a route that carries a card. A body over its limit is not kept but is heard out, so the answer is
 *  a 413 `too-large` the client can read and word; one that keeps coming far past it (`SLACK` more) is given up on
 *  (its stream cancelled: over a socket, `node` cuts the connection). */
export const SLACK = 8 << 20
const EMPTY_BYTES = new Uint8Array(0)
const encoder = new TextEncoder()

export const readLimitedBytes = async (request: Request, limit = 1 << 20): Promise<Uint8Array> => {
  const over = () =>
    new Refused({ code: "too-large", message: `body over ${Math.floor(limit / (1 << 20))} MB`, status: 413, limit })
  const rawLen = request.headers.get("content-length")
  const declared = rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : undefined
  if (declared !== undefined && declared > limit) {
    if (declared > limit + SLACK || !request.body) {
      if (request.body) await request.body.cancel().catch(() => {})
      throw over()
    }
    const reader = request.body.getReader()
    let size = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit + SLACK) {
        await reader.cancel().catch(() => {})
        break
      }
    }
    throw over()
  }
  if (!request.body) return EMPTY_BYTES
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size <= limit) chunks.push(value)
    else {
      chunks.length = 0
      if (size > limit + SLACK) {
        await reader.cancel().catch(() => {})
        throw over()
      }
    }
  }
  if (size > limit) throw over()
  if (chunks.length === 0) return EMPTY_BYTES
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(size)
  let offset = 0
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]
    out.set(chunk, offset)
    offset += chunk.byteLength
    chunks[i] = EMPTY_BYTES
  }
  return out
}

const preReadBodies = new WeakMap<Request, Uint8Array>()
export const attachPreReadBody = (request: Request, bytes: Uint8Array): void => void preReadBodies.set(request, bytes)
export const clearPreReadBody = (request: Request): void => void preReadBodies.delete(request)
export const takePreReadBody = (request: HttpServerRequest.HttpServerRequest): Uint8Array | undefined => {
  const source = request.source
  if (!(source instanceof Request)) return undefined
  const bytes = preReadBodies.get(source)
  if (bytes !== undefined) preReadBodies.delete(source)
  return bytes
}

export const KEEPALIVE_MS = 15_000
const END_FRAME = encoder.encode(TURN_END_FRAME)
const KEEPALIVE_FRAME = encoder.encode(": keepalive\n\n")
const STREAM_HIGH_WATER_MARK = 64

/** SSE frames as an Effect Stream: optional `first` frame, each event, then `TURN_END_FRAME`,
 *  interleaved with `: keepalive\n\n` every `keepaliveMs` on the Effect `Clock`. Halts as soon as `events` completes. */
export const sseFrames = <E extends { readonly kind: string }>(
  events: Stream.Stream<E>,
  first?: [string, unknown],
  keepaliveMs = KEEPALIVE_MS,
): Stream.Stream<Uint8Array> => {
  const frame = (name: string, v: unknown) => encoder.encode(`event: ${name}\ndata: ${JSON.stringify(v)}\n\n`)
  const render = (e: E) => frame(e.kind, e)
  const main = Stream.concat(
    first ? Stream.make(frame(...first)) : Stream.empty,
    Stream.concat(Stream.map(events, render), Stream.make(END_FRAME)),
  )
  if (keepaliveMs <= 0) return main
  const heartbeats = Stream.fromSchedule(Schedule.spaced(Duration.millis(keepaliveMs))).pipe(
    Stream.map(() => KEEPALIVE_FRAME),
  )
  return Stream.merge(main, heartbeats, { haltStrategy: "left" })
}

/** `events` as SSE, after `first` when given, one `event:` per kind. The subscription starts now, whoever reads; the
 *  body's cancel (the reader went away) unsubscribes, nothing more: the turn is the story's. Suspends pulling when
 *  downstream backpressure fills the stream queue so stalled readers cannot buffer unboundedly. */
export const streamResponse = <E extends { readonly kind: string } = PublicEvent>(
  events: Stream.Stream<E>,
  first?: [string, unknown],
  keepaliveMs = KEEPALIVE_MS,
  detach?: () => void,
): HttpServerResponse.HttpServerResponse => {
  let closed = false
  let fiber: Fiber.Fiber<void, unknown> | undefined
  let wake: (() => void) | undefined
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        const waitForPull = Effect.callback<void>((resume) => {
          if (closed || (c.desiredSize ?? 0) > 0) return resume(Effect.void)
          const done = () => {
            if (wake === done) wake = undefined
            resume(Effect.void)
          }
          wake = done
          return Effect.sync(() => {
            if (wake === done) wake = undefined
          })
        })
        fiber = Effect.runFork(
          Stream.runForEach(sseFrames(events, first, keepaliveMs), (chunk) =>
            Effect.suspend(() => {
              if (closed) return Effect.interrupt
              try {
                c.enqueue(chunk)
              } catch {
                closed = true
                return Effect.interrupt
              }
              return (c.desiredSize ?? 0) <= 0 ? waitForPull : Effect.void
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                wake?.()
                if (closed) return
                closed = true
                try {
                  c.close()
                } catch {}
              }),
            ),
            Effect.ignoreCause,
          ),
        )
      },
      pull() {
        wake?.()
      },
      cancel() {
        if (closed) return
        closed = true
        wake?.()
        detach?.()
        if (fiber) Effect.runFork(Fiber.interrupt(fiber))
      },
    },
    { highWaterMark: STREAM_HIGH_WATER_MARK },
  )
  return HttpServerResponse.raw(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" },
  })
}
