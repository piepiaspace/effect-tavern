// The catalog's doors on the wire (runtime catalog/registry.ts): `POST /capabilities/<name>`, the operation's own input
// in, its own output back, in JSON; one that streams (narrate) answers in SSE, its prose as `delta` frames, then
// `output` (or `error`), then `end`. Each call is the catalog's one execution (catalog/execute.ts: decoded, guarded
// with the owner's authority, run, encoded) on the host's models, through the routing a story uses (library.ts
// `capabilityModels`), its code sandbox and its ports: no story, row or session is made.
// A caller may name a stage's route (`?route=polish`) or a model a provider here lists (`?provider=…&model=…`); a key
// never travels either way. A caller that goes away stops the call: the request's abort interrupts its fiber, and an SSE
// reader's cancel its stream, the model's request with them.
//
// Who may call a door at all is decided before any of this, by the gate in front of every route (request-gate.ts): an
// outside page must not spend the player's model credit.
import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import { CALL_CADENCES, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import { TraceSinkRef, type CapabilityTraceEvent } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { ChangesRef, decodeInput, executeDecoded } from "@effect-tavern/runtime/src/catalog/execute.ts"
import type { AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { routed } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { phases, type Phase } from "@effect-tavern/runtime/src/session.ts"
import { Effect, Queue, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { InvalidRequest } from "./errors.ts"
import { diagnose, publicFailure } from "./failure.ts"
import type { Library } from "./library.ts"

/** The route or the model a request names: `route` a stage whose routing every call takes, or `provider` and `model`
 *  together; and the `cadence` its calls come at for the prompt cache (a lone call's, `oneshot`, when unsaid). */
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

const cadenceOf = (url: string): CallCadence | undefined => {
  const cadence = new URL(url, "http://tavern").searchParams.get("cadence")
  if (cadence === null) return undefined
  if (!(CALL_CADENCES as readonly string[]).includes(cadence))
    throw new InvalidRequest({ message: `cadence ${cadence}: not one of ${CALL_CADENCES.join(", ")}` })
  return cadence as CallCadence
}

const all = opsFor(catalog, { surface: "http" })

/** The body as JSON, before the operation's own schema reads it. */
const inputOf = (name: string, text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new InvalidRequest({ message: `${name}: the body is not JSON`, cause })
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
  /** The operation's call on the host's models, sandbox and ports, in the owner's hands (the request gate has let the
   *  caller in): its output as JSON. */
  const call = (op: AnyOp, input: unknown, url: string) =>
    Effect.suspend(() => {
      const cadence = cadenceOf(url)
      const models = lib.capabilityModels(pickOf(url, scripted))
      const run = executeDecoded(op, input, { surface: "http", authority: { kind: "owner" }, ports: lib.ports }).pipe(
        Effect.provideService(ChangesRef, lib.outside.live),
      )
      return routed(
        Effect.map(run, (d) => d.output),
        cadence ? { ...models, cadence } : models,
        lib.sandbox,
      )
    })

  /** What a request's body asks of the operation, read with its schema before any answer starts: a body that is not
   *  its input is a 400, also on a door that streams. */
  const opening = (door: AnyOp, request: HttpServerRequest.HttpServerRequest) =>
    request.text.pipe(
      Effect.orElseSucceed(() => ""),
      Effect.map((text) => inputOf(door.name, text)),
      Effect.flatMap((raw) => decodeInput(door, raw)),
    )

  const answered = (door: AnyOp) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const input = yield* opening(door, request)
      const output = yield* call(door, input, request.url)
      return HttpServerResponse.jsonUnsafe(output)
    }).pipe(Effect.catchCause((cause) => Effect.succeed(badHttp(cause))))

  const streamed = (door: AnyOp) => (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const input = yield* opening(door, request)
      const frames = Stream.callback<Frame>((queue) =>
        Effect.gen(function* () {
          const sink = {
            emit: (e: CapabilityTraceEvent) =>
              e.kind === "delta" ? Queue.offer(queue, e).pipe(Effect.asVoid) : Effect.void,
          }
          const exit = yield* call(door, input, request.url).pipe(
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

  return {
    /** The operations that answer once: TavernApi's `capabilities` group. */
    live: HttpApiBuilder.group(TavernApi, "capabilities", (h) => {
      // one handler a door, each the same: the group's type cannot follow a loop, so it is told
      type Raw = { request: HttpServerRequest.HttpServerRequest }
      let handlers = h as unknown as { handleRaw: (name: string, f: (raw: Raw) => unknown) => typeof handlers }
      for (const door of all.filter((d) => !d.streams))
        handlers = handlers.handleRaw(door.name, ({ request }) => answered(door)(request))
      return handlers as never
    }),
    /** The operations that stream, beside the contract. */
    routes: all
      .filter((d) => d.streams)
      .map((door) =>
        HttpRouter.route("POST", `/capabilities/${door.name}`, (request: HttpServerRequest.HttpServerRequest) =>
          streamed(door)(request),
        ),
      ),
  }
}
