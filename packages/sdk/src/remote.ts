// A running tavern (`tavern serve`) as the place a call runs: the same capability, its input and its output, over
// `POST /capabilities/<name>` (JSON, or SSE for one that streams) and a story's routes (`POST /`, `POST /stop`,
// `GET /nodes`). The tavern runs the call on its own models and sandbox; no key leaves the caller.
import type { CallCadence } from "@effect-tavern/provider/src/cache.ts"
import { capabilityOf, CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse-stream.ts"
import { Effect, Queue, Schema, Stream } from "effect"
import type { Frame } from "./streaming.ts"

/** Where a tavern is, and which of its models a call runs on: the one its own work has there by default, or for every
 *  call a model one of its providers lists (`provider` and `model` together). */
export interface TavernOptions {
  readonly provider?: string
  readonly model?: string
  readonly headers?: Readonly<Record<string, string>>
  /** The fetch the calls go through (the runtime's own when absent). */
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
}

export interface Tavern extends TavernOptions {
  readonly _tag: "Tavern"
  /** The tavern's origin, as `tavern serve` prints it; its routes are under `/api`. */
  readonly url: string
}

/** A running tavern a call can run on, in place of the caller's own models. */
export const tavern = (url: string, options: TavernOptions = {}): Tavern => {
  if ((options.provider === undefined) !== (options.model === undefined))
    throw new TypeError("a tavern's provider and model are named together")
  return { _tag: "Tavern", url: url.replace(/\/+$/, ""), ...options }
}

export const isTavern = (on: unknown): on is Tavern =>
  typeof on === "object" && on !== null && "_tag" in on && on._tag === "Tavern"

const query = (t: Tavern, cadence?: CallCadence) => {
  const q = new URLSearchParams()
  if (cadence) q.set("cadence", cadence)
  if (t.provider !== undefined && t.model !== undefined) {
    q.set("provider", t.provider)
    q.set("model", t.model)
  }
  const s = q.toString()
  return s ? `?${s}` : ""
}

/** One request to the tavern; a fetch that never answered is `unreachable`. */
const send = <E>(
  t: Tavern,
  path: string,
  init: { readonly method: "GET" | "POST"; readonly body?: unknown; readonly story?: number },
  failed: (message: string) => E,
): Effect.Effect<Response, E> =>
  Effect.tryPromise({
    try: (signal) =>
      (t.fetch ?? globalThis.fetch)(`${t.url}/api${path}`, {
        method: init.method,
        signal,
        headers: {
          ...t.headers,
          ...(init.body !== undefined && { "content-type": "application/json" }),
          ...(init.story !== undefined && { "x-tavern-story": String(init.story) }),
        },
        ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      }),
    catch: (e) => failed(`no tavern answered at ${t.url}: ${e instanceof Error ? e.message : String(e)}`),
  })

/** A failure of the tavern's own that is no capability's: a story's routes, a refused request. */
export class TavernError extends Schema.TaggedError<TavernError>()("tavern/TavernError", {
  /** The tavern's code (`busy`, `not-found`, `invalid-request`, …), or `unreachable` when none answered. */
  code: Schema.String,
  message: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {}

/** The tavern's own `{code, message}`, or nothing when what answered was not a tavern. */
const bodyOf = (text: string): Record<string, unknown> | undefined => {
  try {
    const body: unknown = JSON.parse(text)
    return typeof body === "object" && body !== null && "message" in body ? body : undefined
  } catch {
    return undefined
  }
}

const isCode = Schema.is(CapabilityError.fields.code)

/** A capability's failure from a parsed body (or none when what answered was not a tavern): the same `CapabilityError`
 *  a call in process fails with, its provider's facts kept (the upstream's own status, a 429 or a 401, over the
 *  tavern's answer); a refusal of the request itself (a gate, a malformed input) is `rejected`. `status` is the
 *  tavern's HTTP status, absent for a stream's error frame. */
const capabilityFailureFromBody = (
  door: string,
  body: Record<string, unknown> | undefined,
  status?: number,
): CapabilityError => {
  const capability = capabilityOf(door)
  if (!body) return new CapabilityError({ capability, code: "unreachable", message: `HTTP ${status} from no tavern` })
  const { code, message, capability: _named, kind: _frame, fault: faultCode, ...facts } = body
  const own = typeof code === "string" && !isCode(code) ? code : undefined
  return new CapabilityError({
    capability,
    code: isCode(code) ? code : "rejected",
    message: typeof message === "string" ? message : `HTTP ${status}`,
    fault: {
      ...facts,
      ...((typeof faultCode === "string" || own) && { code: typeof faultCode === "string" ? faultCode : own }),
      ...(typeof message === "string" && { message }),
      ...(typeof facts["status"] !== "number" && status !== undefined && { status }),
    },
  })
}

const capabilityFailure = (door: string, text: string, status?: number): CapabilityError =>
  capabilityFailureFromBody(door, bodyOf(text), status)

/** One JSON request to the tavern; a non-2xx answer goes through `refused`, bad JSON through `unreachable`. */
export const sendJson = <O, E>(
  t: Tavern,
  path: string,
  init: { readonly method: "GET" | "POST"; readonly body?: unknown; readonly story?: number },
  unreachable: (message: string) => E,
  refused: (status: number, text: string) => E,
): Effect.Effect<O, E> =>
  Effect.gen(function* () {
    const res = yield* send(t, path, init, unreachable)
    const text = yield* Effect.tryPromise({ try: () => res.text(), catch: (e) => unreachable(String(e)) })
    if (!res.ok) return yield* Effect.fail(refused(res.status, text))
    return yield* Effect.try({ try: () => JSON.parse(text) as O, catch: () => unreachable("the answer was not JSON") })
  })

/** A door's answer, in JSON, its model calls at the caller's `cadence` (the tavern's own when unsaid). */
export const door = <O>(
  t: Tavern,
  name: string,
  input: unknown,
  cadence?: CallCadence,
): Effect.Effect<O, CapabilityError> =>
  sendJson<O, CapabilityError>(
    t,
    `/capabilities/${name}${query(t, cadence)}`,
    { method: "POST", body: input },
    (message) => new CapabilityError({ capability: capabilityOf(name), code: "unreachable", message }),
    (status, text) => capabilityFailure(name, text, status),
  )

/** A streaming door's frames (serve-capabilities.ts): its prose as it is written (`delta`), then its one `output`, held
 *  until the tavern has said the stream is over, so an output is only ever a whole answer's. Its `error` frame fails the
 *  stream as the capability's failure; one that breaks off, ends with no output or goes on after it is `unreachable`. */
export const doorStream = <O>(
  t: Tavern,
  name: string,
  input: unknown,
  cadence?: CallCadence,
): Stream.Stream<Frame<O>, CapabilityError> =>
  Stream.suspend(() => {
    const unreachable = (message: string) =>
      new CapabilityError({ capability: capabilityOf(name), code: "unreachable", message })
    let output: Frame<O> | undefined
    return sse<Frame<O> | ({ readonly kind: "error" } & Record<string, unknown>), CapabilityError>(
      t,
      `/capabilities/${name}${query(t, cadence)}`,
      { method: "POST", body: input },
      unreachable,
      (status, text) => capabilityFailure(name, text, status),
    ).pipe(
      Stream.mapEffect((frame): Effect.Effect<Frame<O>, CapabilityError> => {
        if (frame.kind === "error") return Effect.fail(capabilityFailureFromBody(name, frame))
        if (output) return Effect.fail(unreachable("the tavern's stream broke: it went on after its output"))
        if (frame.kind === "output") output = frame
        return Effect.succeed(frame)
      }),
      Stream.filter((frame) => frame.kind === "delta"),
      Stream.concat(
        Stream.suspend(() =>
          output ? Stream.succeed(output) : Stream.fail(unreachable("the tavern's stream ended with no output")),
        ),
      ),
    )
  })

/** An SSE answer's frames, read as they come; the request is cancelled when the reader stops. A 204 is no frame; an
 *  answer that stops before its `end` was cut off, and is `unreachable`. */
export const sse = <F, E>(
  t: Tavern,
  path: string,
  init: { readonly method: "POST"; readonly body: unknown; readonly story?: number },
  unreachable: (message: string) => E,
  refused: (status: number, text: string) => E,
): Stream.Stream<F, E> =>
  Stream.callback<F, E>((queue) =>
    Effect.gen(function* () {
      const res = yield* send(t, path, init, unreachable)
      if (res.status === 204) return yield* Queue.end(queue)
      if (!res.ok || !res.body) {
        const text = yield* Effect.promise(() => res.text().catch(() => ""))
        return yield* Queue.fail(queue, refused(res.status, text))
      }
      const body = res.body
      const controller = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => controller.abort()))
      yield* Effect.tryPromise({
        try: () => readTurnEvents<F>(body, (frame) => void Queue.offerUnsafe(queue, frame), controller.signal),
        catch: (e) => unreachable(`the tavern's stream broke: ${e instanceof Error ? e.message : String(e)}`),
      }).pipe(
        Effect.matchEffect({
          onFailure: (e) => Queue.fail(queue, e),
          onSuccess: (ended) =>
            ended
              ? Queue.end(queue)
              : Queue.fail(queue, unreachable("the tavern's stream broke: it stopped before its end")),
        }),
      )
    }),
  )
