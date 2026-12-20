// The doors of callers from outside the running client, beside the session's wire (serve.ts): `/mcp`, the catalog for
// an outside agent (mcp/), and `/live`, what the running client hears and says back about them (outside-live.ts):
// `GET /live` the stream of changes and questions, `PUT /live/focus` what the player has focused, `POST /live/answers`
// the player's answer to a question. They sit outside the Effect router so a call's body may be as large as the app's
// loopback lets in (2 MiB) and its answers stay MCP's own, not the wire's reshaped 404s.
//
// `/mcp` opens only where its host says who may call (`Admit`): a listening server's operator token, the app's loopback.
// `/live` never answers what the loopback carried: an outside agent does not answer its own question.
import { ChangesRef } from "@effect-tavern/runtime/src/catalog/execute.ts"
import { catalogDoors } from "@effect-tavern/runtime/src/catalog/codemode.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { routed } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { OutsideAnswer, UiFocus } from "@effect-tavern/runtime/src/outside.ts"
import { Effect, Option, Schema, Stream } from "effect"
import type { Library } from "./library.ts"
import { MCP_PATH, mcpHttp, type Admit } from "./mcp/http.ts"
import { mcpServer, type McpTool } from "./mcp/server.ts"
import { VIA_HEADER, VIA_LOOPBACK } from "./outside.ts"

export type { Admit }
type Wire = (request: Request) => Promise<Response>

/** What MCP lists: every operation the catalog opens to it, then its own doors (search, inspect, Code Mode). */
const mcpOps = opsFor(catalog, { surface: "mcp" })
export const MCP_TOOLS: readonly McpTool[] = [...mcpOps, ...catalogDoors(mcpOps)]

/** The MCP server over a library: its calls on the host's models (each its own route), sandbox and change sink. */
export const mcpOf = (lib: Library, version: string, tools = MCP_TOOLS) =>
  mcpServer({
    tools,
    // the catalog's operations need what `routed` provides (models, sandbox) and nothing else: AnyOp says any
    run: <A, E>(effect: Effect.Effect<A, E, any>) =>
      routed(
        Effect.provideService(effect, ChangesRef, lib.outside.live),
        lib.capabilityModels({}),
        lib.sandbox,
      ) as Effect.Effect<A, E>,
    scope: Effect.sync(() => lib.outside.settings.read().scope),
    ports: lib.ports,
    live: lib.outside.live,
    shelf: () => lib.cards.list(),
    version,
  })

const viaLoopback = (request: Request) => request.headers.get(VIA_HEADER) === VIA_LOOPBACK
const encoder = new TextEncoder()
const status = (code: number, message?: string) =>
  new Response(message === undefined ? null : JSON.stringify({ error: message }), {
    status: code,
    headers: { "content-type": "application/json" },
  })
const decodeFocus = Schema.decodeUnknownOption(Schema.NullOr(UiFocus))
const decodeAnswer = Schema.decodeUnknownOption(OutsideAnswer)
const bodyJson = (request: Request): Promise<unknown> => request.json().catch(() => undefined)

/** The client's live stream: SSE frames, a keep-alive comment every 15 s. */
const liveStream = (lib: Library, signal: AbortSignal) => {
  const frames = lib.outside.live.frames().pipe(
    Stream.map((f) => encoder.encode(`data: ${JSON.stringify(f)}\n\n`)),
    Stream.merge(Stream.tick("15 seconds").pipe(Stream.map(() => encoder.encode(": keep-alive\n\n")))),
  )
  const body = Stream.toReadableStream(Stream.concat(Stream.make(encoder.encode(": open\n\n")), frames))
  signal.addEventListener("abort", () => void body.cancel().catch(() => {}), { once: true })
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
  })
}

/** `wire` with the outside doors before it. `admit` absent: no MCP here. */
export const outsideDoor = (
  lib: Library,
  wire: Wire,
  { admit, version, tools }: { admit?: Admit; version: string; tools?: readonly McpTool[] },
): Wire => {
  const mcp = admit && mcpHttp(mcpOf(lib, version, tools), admit, viaLoopback)
  return async (request) => {
    const path = new URL(request.url).pathname
    if (path === MCP_PATH) return mcp ? mcp(request) : status(404, "no MCP door on this tavern")
    if (path !== "/live" && !path.startsWith("/live/")) return wire(request)
    if (!admit) return status(404)
    if (viaLoopback(request)) return status(403, "an outside caller does not reach the player's live stream")
    if (path === "/live" && request.method === "GET") return liveStream(lib, request.signal)
    if (path === "/live/focus" && request.method === "PUT") {
      const focus = decodeFocus(await bodyJson(request))
      if (Option.isNone(focus)) return status(400, "a focus is {page, card?, story?} or null")
      lib.outside.live.setFocus(focus.value)
      return status(204)
    }
    if (path === "/live/answers" && request.method === "POST") {
      const answer = decodeAnswer(await bodyJson(request))
      if (Option.isNone(answer)) return status(400, "an answer is {id, approved}")
      return lib.outside.live.answer(answer.value.id, answer.value.approved)
        ? status(204)
        : status(410, "that question is closed")
    }
    return status(405)
  }
}
