// The free chats on the wire (#352, library-chats.ts): the JSON routes of TavernApi's `chats` group (runtime
// api-chats.ts) and, beside the contract, what streams and what is a file. `POST /chats` opens a conversation by its
// first line and answers in SSE from the run's id on (`run`, then `created` the moment the conversation exists, then
// the turn's frames); `POST /chats/:id/commands` is any command (a run's frames, or the one `change` of a write that
// asks no model); `GET /chats/:id/run` attaches to the run in flight (`attach`: its snapshot and the questions open,
// then live; 204 when idle). A refusal (a bad body, a stale revision, a busy chat, no model, a protocol conflict) is
// answered in JSON before any stream and before anything is written. A reader that answers the run's questions says
// so with `?answers=1` (the player's client); any other is never asked, and a question asked of nobody is refused at
// once. `GET /chats/:id/blobs/:hash` is a body the chat's own nodes name, never another's; `export.md` and
// `export.json` are export-chat.ts's. Closing a stream stops nothing: the run is the chat's.
import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import type { ChatFrame } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { NodeId, ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect, Schema, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { InvalidRequest } from "./errors.ts"
import { disposition } from "./export.ts"
import { ifNoneMatchMatches } from "./http-etag.ts"
import type { Library } from "./library.ts"

type Reply = <A>(f: () => A | Promise<A>, status?: number) => Effect.Effect<A | HttpServerResponse.HttpServerResponse>

const notFound = (message: string) => HttpServerResponse.jsonUnsafe({ code: "not-found", message }, { status: 404 })

/** A handler on a path id that names a conversation; one that cannot is a 404. */
const onChat = <A, E, R>(raw: string | undefined, f: (id: StoryId) => Effect.Effect<A, E, R>) => {
  const id = Number(raw)
  return Schema.is(StoryId)(id) ? f(id) : Effect.succeed(notFound("Invalid chat ID"))
}
const nodeOf = (raw: string) => {
  const n = Number(raw)
  if (!Schema.is(NodeId)(n)) throw new InvalidRequest({ message: "Invalid node ID" })
  return n
}
const answers = (url: string) => new URL(url, "http://tavern").searchParams.get("answers") === "1"
const json = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new InvalidRequest({ message: "Invalid request body", cause })
  }
}

export const chatDoors = (
  lib: Library,
  {
    reply,
    stream,
  }: {
    reply: Reply
    /** Frames as SSE (serve.ts `streamResponse`): one `event:` per kind, then the end frame. */
    stream: (frames: Stream.Stream<ChatFrame>) => HttpServerResponse.HttpServerResponse
  },
) => {
  const chats = lib.chats
  /** A streaming route's body, read and answered: its frames, or the refusal in JSON. */
  const streamed = (
    request: HttpServerRequest.HttpServerRequest,
    f: (body: unknown) => Stream.Stream<ChatFrame> | undefined,
  ) =>
    Effect.flatMap(request.text.pipe(Effect.orElseSucceed(() => "")), (text) =>
      reply(() => {
        const frames = f(text ? json(text) : undefined)
        return frames ? stream(frames) : HttpServerResponse.empty({ status: 204 })
      }),
    )
  const route = <E, R>(
    method: "GET" | "POST",
    path: string,
    f: (
      request: HttpServerRequest.HttpServerRequest,
      params: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) =>
    HttpRouter.route(method, path as HttpRouter.PathInput, (request: HttpServerRequest.HttpServerRequest) =>
      Effect.flatMap(HttpRouter.RouteContext, ({ params }) => f(request, params)),
    )
  const exportRoute = (ext: "md" | "json") =>
    route("GET", `/chats/:id/export.${ext}`, (_request, params) =>
      onChat(params["id"], (id) =>
        reply(() => {
          const x = chats.exported(id)
          if (!x) return notFound(`no chat ${id}`)
          return HttpServerResponse.text(ext === "md" ? chats.markdown(x) : JSON.stringify(chats.backup(x), null, 2), {
            headers: {
              "content-type": ext === "md" ? "text/markdown; charset=utf-8" : "application/json",
              "content-disposition": disposition(x.chat, ext, "chat"),
            },
          })
        }),
      ),
    )

  return {
    live: HttpApiBuilder.group(TavernApi, "chats", (h) =>
      h
        .handle("list", () => reply(() => chats.list()))
        .handle("search", ({ query }) => reply(() => chats.search(query.q ?? "")))
        .handle("deleteMany", ({ payload }) => reply(() => chats.delMany(payload.ids)))
        .handle("get", ({ params }) => onChat(params.id, (id) => reply(() => chats.get(id), 404)))
        .handle("patch", ({ params, payload }) => onChat(params.id, (id) => reply(() => chats.patch(id, payload))))
        .handle("remove", ({ params }) => onChat(params.id, (id) => reply(() => chats.del(id))))
        .handle("stop", ({ params, payload }) => onChat(params.id, (id) => reply(() => chats.stop(id, payload.runId))))
        .handle("answer", ({ params, payload }) =>
          onChat(params.id, (id) =>
            reply(() => {
              const { runId, ask, ...answer } = payload
              return chats.answer(id, runId, ask, answer)
            }),
          ),
        )
        .handle("calls", ({ params }) =>
          onChat(params.id, (id) => reply(() => chats.calls(id, nodeOf(params.node)), 404)),
        )
        .handle("incident", ({ params }) =>
          onChat(params.id, (id) => reply(() => chats.incident(id, nodeOf(params.node)))),
        )
        .handle("removeAttachment", ({ params }) =>
          onChat(params.id, (id) =>
            reply(() => {
              const hash = params.hash
              if (!Schema.is(ObjectId)(hash)) return notFound(`chat ${id} names no attachment ${hash}`)
              return chats.removeAttachment(id, nodeOf(params.node), hash)
            }),
          ),
        ),
    ),
    routes: [
      route("POST", "/chats", (request) => streamed(request, (body) => chats.open(body, answers(request.url)))),
      route("POST", "/chats/:id/commands", (request, params) =>
        onChat(params["id"], (id) => streamed(request, (body) => chats.command(id, body, answers(request.url)))),
      ),
      route("GET", "/chats/:id/run", (request, params) =>
        onChat(params["id"], (id) => streamed(request, () => chats.attach(id, answers(request.url)))),
      ),
      route("GET", "/chats/:id/blobs/:hash", (request, params) =>
        onChat(params["id"], (id) =>
          reply(() => {
            const hash = params["hash"] ?? ""
            if (!Schema.is(ObjectId)(hash)) return notFound(`chat ${id} names no blob ${hash}`)
            const etag = `"${hash}"`
            const cacheHeaders = { etag, "cache-control": "private, max-age=31536000, immutable" }
            if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
              if (!chats.hasBlob(id, hash)) return notFound(`chat ${id} names no blob ${hash}`)
              return HttpServerResponse.empty({ status: 304, headers: cacheHeaders })
            }
            const body = chats.blob(id, hash)
            if (body === undefined) return notFound(`chat ${id} names no blob ${hash}`)
            return HttpServerResponse.text(body, {
              headers: { "content-type": "text/plain; charset=utf-8", ...cacheHeaders },
            })
          }),
        ),
      ),
      route("GET", "/chats/:id/attachments/:hash", (request, params) =>
        onChat(params["id"], (id) =>
          reply(() => {
            const hash = params["hash"] ?? ""
            if (!Schema.is(ObjectId)(hash)) return notFound(`chat ${id} names no attachment ${hash}`)
            const etag = `"${hash}"`
            const cacheHeaders = { etag, "cache-control": "private, max-age=31536000, immutable" }
            if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
              if (!chats.hasAttachment(id, hash)) return notFound(`chat ${id} names no attachment ${hash}`)
              return HttpServerResponse.empty({ status: 304, headers: cacheHeaders })
            }
            const body = chats.attachment(id, hash)
            if (body === undefined) return notFound(`chat ${id} names no attachment ${hash}`)
            return HttpServerResponse.text(body, {
              headers: { "content-type": "text/plain; charset=utf-8", ...cacheHeaders },
            })
          }),
        ),
      ),
      exportRoute("md"),
      exportRoute("json"),
    ],
  }
}
