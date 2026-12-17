// The capabilities' doors on the wire (runtime capabilities/doors.ts): `POST /capabilities/<name>`, the capability's own
// input in, its own output back, in JSON; a door that streams (narrate) answers in SSE, its prose as `delta` frames,
// then `output` (or `error`), then `end`. Each call runs the in-process capability on the host's models, through the
// routing a story uses (library.ts `capabilityModels`), and its code sandbox: no story, row or session is made or read.
// A caller may name a stage's route (`?route=polish`) or a model a provider here lists (`?provider=…&model=…`); a key
// never travels either way. A caller that goes away stops the call: the request's abort interrupts its fiber, and an SSE
// reader's cancel its stream, the model's request with them.
//
// Only a caller that is not a web page, or the tavern's own page, gets in (`gate`): an outside page must not spend the
// player's model credit.
import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import { doors, type Door, type DoorName } from "@effect-tavern/runtime/src/capabilities/doors.ts"
import {
  CodeSandbox,
  TraceSinkRef,
  type CapabilityTraceEvent,
  type ModelRouter,
} from "@effect-tavern/runtime/src/capabilities/env.ts"
import { routed } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { phases, type Phase } from "@effect-tavern/runtime/src/session.ts"
import { Effect, Queue, Schema, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { InvalidRequest } from "./errors.ts"
import { diagnose, publicFailure } from "./failure.ts"
import type { Library } from "./library.ts"

/** A name no rebinding can point at a page's own server: an address, or `localhost` (RFC 6761). */
const unrebindable = (hostname: string) =>
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) ||
  (hostname.startsWith("[") && hostname.endsWith("]"))

/** Why a request may not call a capability, or nothing. A caller that is no web page (a command, an SDK, the app's own
 *  page answered in-process) sends neither `Origin` nor `Sec-Fetch-Site`. A page sends one of them, and may call only
 *  from the tavern's own origin, at an address or `localhost`: another site's page is refused by its origin (a
 *  `no-cors` POST carries it too), and one that rebinds its own name to this machine by the name it is reached at. */
export const gate = (headers: Readonly<Record<string, string | undefined>>): string | undefined => {
  const site = headers["sec-fetch-site"]
  const origin = headers["origin"]
  if (site === undefined && origin === undefined) return undefined
  const host = headers["host"] ?? ""
  if (site !== undefined && site !== "same-origin" && site !== "none") return `a ${site} page may not call a capability`
  if (origin !== undefined) {
    let from: string | undefined
    try {
      from = new URL(origin).host
    } catch {}
    if (from !== host) return `a page from ${origin} may not call a capability`
  }
  let hostname = ""
  try {
    hostname = new URL(`http://${host}`).hostname
  } catch {}
  if (!unrebindable(hostname)) return `a page at ${host} may not call a capability`
  return undefined
}

/** The route or the model a request names: `route` a stage whose routing every call takes, or `provider` and `model`
 *  together. */
const pickOf = (url: string, scripted: boolean): { route?: Phase; pair?: { provider: ProviderId; model: ModelId } } => {
  const q = new URL(url, "http://tavern").searchParams // the request's path and query
  const route = q.get("route")
  const provider = q.get("provider")
  const model = q.get("model")
  if (route !== null && !(phases as readonly string[]).includes(route))
    throw new InvalidRequest({ message: `route ${route}: not a stage (${phases.join(", ")})` })
  if ((provider === null) !== (model === null))
    throw new InvalidRequest({ message: "provider and model are named together" })
  if (provider !== null && scripted)
    throw new InvalidRequest({ message: "this tavern runs every call on its scripted model (MODEL=fake)" })
  return {
    ...(route !== null && { route: route as Phase }),
    ...(provider !== null &&
      model !== null && { pair: { provider: ProviderId.make(provider), model: ModelId.make(model) } }),
  }
}

type AnyDoor = Door<Door["input"], Door["output"], ModelRouter>
const doorOf = (name: DoorName) => doors[name] as unknown as AnyDoor

/** The door's input, read from the body: exactly its schema's fields. */
const inputOf = (name: DoorName, door: AnyDoor, text: string): unknown => {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (cause) {
    throw new InvalidRequest({ message: `${name}: the body is not JSON`, cause })
  }
  try {
    return Schema.decodeUnknownSync(door.input, { onExcessProperty: "error" })(value)
  } catch (e) {
    if (Schema.isSchemaError(e)) throw new InvalidRequest({ message: `${name}: ${e.message}` })
    throw e
  }
}

const OPEN_FRAME = new TextEncoder().encode(": open\n\n")

/** A frame of a streaming door. */
type Frame =
  | Extract<CapabilityTraceEvent, { kind: "delta" }>
  | { readonly kind: "output"; readonly output: unknown }
  | ({ readonly kind: "error" } & ReturnType<typeof publicFailure>)

export const capabilityDoors = (
  lib: Library,
  {
    scripted,
    keepaliveMs,
    badHttp,
    sse,
  }: {
    scripted: boolean
    keepaliveMs: number
    badHttp: (e: unknown) => HttpServerResponse.HttpServerResponse
    sse: (frames: Stream.Stream<Frame>, first: undefined, keepaliveMs: number) => Stream.Stream<Uint8Array>
  },
) => {
  /** The door's call on the host's models and sandbox. */
  const call = (door: AnyDoor, input: unknown, url: string) =>
    Effect.suspend(() => {
      const run = routed(door.run(input), lib.capabilityModels(pickOf(url, scripted)))
      return lib.sandbox ? Effect.provideService(run, CodeSandbox, lib.sandbox) : run
    })

  const refusal = (reason: string) =>
    HttpServerResponse.jsonUnsafe({ code: "rejected", message: reason }, { status: 403 })

  /** What a request's body asks of the door, or why it may not. */
  const opening = (name: DoorName, request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const refused = gate(request.headers)
      if (refused) return { refused: refusal(refused) }
      const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
      return { input: inputOf(name, doorOf(name), text) }
    })

  const answered = (name: DoorName) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const opened = yield* opening(name, request)
      if (opened.refused) return opened.refused
      const output = yield* call(doorOf(name), opened.input, request.url)
      return HttpServerResponse.jsonUnsafe(output)
    }).pipe(Effect.catchCause((cause) => Effect.succeed(badHttp(cause))))

  const streamed = (name: DoorName) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const opened = yield* opening(name, request)
      if (opened.refused) return opened.refused
      const door = doorOf(name)
      const frames = Stream.callback<Frame>((queue) =>
        Effect.gen(function* () {
          const sink = {
            emit: (e: CapabilityTraceEvent) =>
              e.kind === "delta" ? Queue.offer(queue, e).pipe(Effect.asVoid) : Effect.void,
          }
          const exit = yield* call(door, opened.input, request.url).pipe(
            Effect.provideService(TraceSinkRef, sink),
            Effect.exit,
          )
          yield* Queue.offer(
            queue,
            exit._tag === "Success"
              ? { kind: "output", output: exit.value }
              : { kind: "error", ...publicFailure(diagnose(exit.cause)) },
          )
          yield* Queue.end(queue)
        }),
      )
      // a comment first: the answer's head goes out now, not with the first word (a model can take a while)
      return HttpServerResponse.stream(Stream.concat(Stream.make(OPEN_FRAME), sse(frames, undefined, keepaliveMs)), {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache" },
      })
    }).pipe(Effect.catchCause((cause) => Effect.succeed(badHttp(cause))))

  const names = Object.keys(doors) as DoorName[]
  const streaming = names.filter((name) => "streams" in doors[name])
  return {
    /** The doors that answer once: TavernApi's `capabilities` group. */
    live: HttpApiBuilder.group(TavernApi, "capabilities", (h) => {
      // one handler a door, each the same: the group's type cannot follow a loop, so it is told
      type Raw = { request: HttpServerRequest.HttpServerRequest }
      let handlers = h as unknown as { handleRaw: (name: string, f: (raw: Raw) => unknown) => typeof handlers }
      for (const name of names.filter((n) => !streaming.includes(n)))
        handlers = handlers.handleRaw(name, ({ request }) => answered(name)(request))
      return handlers as never
    }),
    /** The doors that stream, beside the contract. */
    routes: streaming.map((name) =>
      HttpRouter.route("POST", `/capabilities/${name}`, (request: HttpServerRequest.HttpServerRequest) =>
        streamed(name)(request),
      ),
    ),
  }
}
