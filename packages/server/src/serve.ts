// The wire adapter at the session's seam: one process, a session per story, no logic of its own.
// All JSON routes are declared in `@effect-tavern/runtime/src/api.ts` (`TavernApi`) and mounted via
// `HttpApiBuilder.layer`; streaming SSE routes (`POST /`, `GET /turn`), file downloads
// (`/stories/:id/export.{md,json}`, `/cards/:id/export.yaml`) and raw text card uploads (`POST /cards`)
// sit beside them on native `HttpRouter` routes. Both merge into a single standard Web `Wire` via
// `HttpRouter.toWebHandler`.
import { ForkPayload, StoryUpdatePayload, TavernApi } from "@effect-tavern/runtime/src/api.ts"
import {
  CardId,
  DepotId,
  HatId,
  NodeId,
  PackId,
  PersonaId,
  ProviderId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import { CheckpointKind } from "@effect-tavern/runtime/src/storage.ts"
import { Duration, Effect, Fiber, FileSystem, Layer, Path, Schedule, Schema, Stream } from "effect"
import { Etag, HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { extname, join, resolve, sep } from "node:path"
import { version } from "./cli/config.ts"
import { InvalidRequest, Refused } from "./errors.ts"
import { backup, cardDisposition, disposition, markdown } from "./export.ts"
import { diagnose, publicFailure } from "./failure.ts"
import type { Library, PublicEvent } from "./library.ts"
import { readInput } from "./request-input.ts"
import type { Wire } from "./wire.ts"

/** A request's body as bytes, up to `limit` bytes: 1 MB for what is a setting or an action, the card ceiling
 *  (`CARD_BYTES`) on a route that carries a card. A body over its limit is not kept but is heard out, so the answer is
 *  a 413 `too-large` the client can read and word; one that keeps coming far past it (`SLACK` more) is given up on
 *  (its stream cancelled: over a socket, `node` cuts the connection). */
const SLACK = 8 << 20
const readLimitedBytes = async (request: Request, limit = 1 << 20): Promise<Uint8Array> => {
  if (!request.body) return new Uint8Array(0)
  const over = () =>
    new Refused({ code: "too-large", message: `body over ${Math.floor(limit / (1 << 20))} MB`, status: 413 })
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
  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

const isCardBodyRoute = (method: string, pathname: string): boolean =>
  (method === "POST" &&
    (pathname === "/cards" || pathname === "/preview" || /^\/author\/(compile|sort|review)$/.test(pathname))) ||
  (method === "PUT" && /^\/cards\/[^/]+\/whole$/.test(pathname))

const defaultsEmptyJsonObject = (method: string, pathname: string): boolean =>
  method === "POST" &&
  (pathname === "/cards/new" ||
    pathname === "/cards/free-chat" ||
    /^\/packs\/[^/]+\/fork$/.test(pathname) ||
    /^\/providers\/[^/]+\/test$/.test(pathname))

const isRawTextRoute = (method: string, pathname: string): boolean => method === "POST" && pathname === "/cards"

const StrictStoryBody = Schema.decodeUnknownSync(StoryUpdatePayload, { onExcessProperty: "error" })
const StrictForkBody = Schema.decodeUnknownSync(ForkPayload, { onExcessProperty: "error" })

const encoder = new TextEncoder()
const json = (status: number, v: unknown) => {
  const bytes = encoder.encode(JSON.stringify(v))
  return new Response(bytes, {
    status,
    headers: { "content-type": "application/json", "content-length": String(bytes.byteLength) },
  })
}

export const KEEPALIVE_MS = 15_000
const END_FRAME = encoder.encode(TURN_END_FRAME)
const KEEPALIVE_FRAME = encoder.encode(": keepalive\n\n")

export interface HandleOptions {
  /** A local directory may be added as a card library: only where the caller is the person at the terminal (a
   *  command that opened the library itself), never on a listener. */
  dirs?: boolean
  /** Every stage runs on the scripted model (MODEL=fake): said on GET /host. */
  scripted?: boolean
  /** The page is served beside the API: said on GET /host. */
  page?: boolean
  /** SSE comment heartbeat interval in ms while a turn stream is open; default `KEEPALIVE_MS` (15_000). */
  keepaliveMs?: number
}

function parseJsonBody<A>(text: string, decode: (value: unknown) => A): A {
  try {
    return readInput(decode, JSON.parse(text))
  } catch (e) {
    if (e instanceof SyntaxError) throw new InvalidRequest({ message: "Invalid request body", cause: e })
    throw e
  }
}

function routeId<S extends Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  stored?: () => readonly { id: S["Type"] }[],
): S["Type"] {
  // HttpRouter (FindMyWay) has already decoded path parameters once; never decode a second time.
  if (Schema.is(schema)(value)) return value
  const existing = stored?.().find((row) => row.id === value)
  if (existing) return existing.id
  throw new InvalidRequest({ message: "Invalid resource ID" })
}

function readNode(raw: string) {
  const n = Number(raw)
  if (!Schema.is(NodeId)(n)) throw new InvalidRequest({ message: "Invalid node ID" })
  return n
}

function storyFromHeader(header: string | undefined): StoryId | undefined {
  if (header === undefined) return undefined
  const value = Number(header)
  return Schema.is(StoryId)(value) ? value : undefined
}

const notFoundResponse = (message = "not found", code = "not-found") =>
  HttpServerResponse.jsonUnsafe({ code, message }, { status: 404 })

/** SSE frames as an Effect Stream: optional `first` frame, each event, then `TURN_END_FRAME`,
 *  interleaved with `: keepalive\n\n` every `keepaliveMs` on the Effect `Clock`. Halts as soon as `events` completes. */
export const sseFrames = (
  events: Stream.Stream<PublicEvent>,
  first?: [string, unknown],
  keepaliveMs = KEEPALIVE_MS,
): Stream.Stream<Uint8Array> => {
  const frame = (name: string, v: unknown) => encoder.encode(`event: ${name}\ndata: ${JSON.stringify(v)}\n\n`)
  const main = Stream.concat(
    first ? Stream.make(frame(...first)) : Stream.empty,
    Stream.concat(
      Stream.map(events, (e) => frame(e.kind, e)),
      Stream.make(END_FRAME),
    ),
  )
  if (keepaliveMs <= 0) return main
  const heartbeats = Stream.fromSchedule(Schedule.spaced(Duration.millis(keepaliveMs))).pipe(
    Stream.map(() => KEEPALIVE_FRAME),
  )
  return Stream.merge(main, heartbeats, { haltStrategy: "left" })
}

/** `events` as SSE, after `first` when given, one `event:` per kind. The subscription starts now, whoever reads; the
 *  body's cancel (the reader went away) unsubscribes, nothing more: the turn is the story's. */
const streamResponse = (
  events: Stream.Stream<PublicEvent>,
  first?: [string, unknown],
  keepaliveMs = KEEPALIVE_MS,
): HttpServerResponse.HttpServerResponse => {
  let closed = false
  let fiber: Fiber.Fiber<void, unknown> | undefined
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      fiber = Effect.runFork(
        Stream.runForEach(sseFrames(events, first, keepaliveMs), (chunk) =>
          Effect.sync(() => {
            if (!closed) c.enqueue(chunk)
          }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (closed) return
              closed = true
              c.close()
            }),
          ),
        ),
      )
    },
    cancel() {
      if (closed) return
      closed = true
      if (fiber) Effect.runFork(Fiber.interrupt(fiber))
    },
  })
  return HttpServerResponse.raw(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  })
}

export const handle = (
  lib: Library,
  { dirs = false, scripted = false, page = false, keepaliveMs = KEEPALIVE_MS }: HandleOptions = {},
): Wire => {
  const badWeb = (e: unknown, status = 400) => {
    const diagnosis = diagnose(e, status)
    if (diagnosis.facts.code === "internal") lib.reportDefect(diagnosis.facts.stack ?? diagnosis.facts.message)
    return json(diagnosis.httpStatus, publicFailure(diagnosis))
  }

  const badHttp = (e: unknown, status = 400): HttpServerResponse.HttpServerResponse => {
    const diagnosis = diagnose(e, status)
    if (diagnosis.facts.code === "internal") lib.reportDefect(diagnosis.facts.stack ?? diagnosis.facts.message)
    return HttpServerResponse.jsonUnsafe(publicFailure(diagnosis), { status: diagnosis.httpStatus })
  }

  const reply = <A>(f: () => A | Promise<A>, status = 400): Effect.Effect<A | HttpServerResponse.HttpServerResponse> =>
    Effect.tryPromise({ try: async () => await f(), catch: (e) => e }).pipe(
      Effect.catch((e) => Effect.succeed(badHttp(e, status))),
    )

  const replyResponse = (
    f: () => HttpServerResponse.HttpServerResponse | Promise<HttpServerResponse.HttpServerResponse>,
    status = 400,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
    Effect.tryPromise({ try: async () => await f(), catch: (e) => e }).pipe(
      Effect.catch((e) => Effect.succeed(badHttp(e, status))),
    )

  const stories = (asked: StoryId | undefined, current?: StoryId) => {
    const rows = lib.stories.list()
    const named = current ?? (asked !== undefined && lib.exists(asked) ? asked : undefined)
    return { current: named ?? rows[0]?.id ?? null, stories: rows }
  }

  const requireStory = (header: string | undefined): StoryId | HttpServerResponse.HttpServerResponse => {
    const asked = storyFromHeader(header)
    if (asked === undefined || !lib.exists(asked)) return notFoundResponse(`no story ${asked ?? ""}`.trim())
    return asked
  }

  const HostLive = HttpApiBuilder.group(TavernApi, "host", (h) =>
    h.handle("get", () => Effect.succeed({ version, scripted, page, pid: process.pid })),
  )

  const StoriesLive = HttpApiBuilder.group(TavernApi, "stories", (h) =>
    h
      .handle("list", ({ headers }) => reply(() => stories(storyFromHeader(headers["x-tavern-story"]))))
      .handle("create", ({ headers, payload }) =>
        reply(() => stories(storyFromHeader(headers["x-tavern-story"]), lib.stories.create(payload.card))),
      )
      .handle("deleteMany", ({ headers, payload }) =>
        reply(() => (lib.stories.delMany(payload.ids), stories(storyFromHeader(headers["x-tavern-story"])))),
      )
      .handle("search", ({ query }) => reply(() => lib.stories.search(query.q ?? "")))
      .handleRaw("update", ({ params, headers, request }) =>
        Effect.gen(function* () {
          const id = Number(params.id)
          if (!Schema.is(StoryId)(id)) return notFoundResponse("Invalid story ID")
          const asked = storyFromHeader(headers["x-tavern-story"])
          const raw = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
          return yield* reply(() => {
            if (!lib.exists(id)) return notFoundResponse(`no story ${id}`)
            const b = parseJsonBody(raw, StrictStoryBody)
            if (b.open) {
              if (Object.keys(b).length !== 1) throw new InvalidRequest({ message: "open must be requested alone" })
              return stories(asked, id)
            }
            if (b.useCardPack) {
              if (Object.keys(b).length !== 1)
                throw new InvalidRequest({ message: "useCardPack must be requested alone" })
              lib.stories.useCardPack(id)
              return stories(asked, id)
            }
            if (b.pack !== undefined) lib.stories.pack(id, b.pack)
            if (b.title !== undefined) lib.stories.title(id, b.title)
            if (b.starred !== undefined) lib.stories.star(id, b.starred)
            if (b.persona !== undefined) lib.stories.persona(id, b.persona)
            if (b.follow) lib.stories.follow(id)
            return stories(asked)
          })
        }),
      )
      .handle("remove", ({ params, headers }) => {
        const id = Number(params.id)
        if (!Schema.is(StoryId)(id)) return Effect.succeed(notFoundResponse("Invalid story ID"))
        const asked = storyFromHeader(headers["x-tavern-story"])
        return reply(() => {
          if (!lib.exists(id)) return notFoundResponse(`no story ${id}`)
          lib.stories.del(id)
          return stories(asked)
        }, 409)
      }),
  )

  const checkpointTarget = (rawKind: string, rawId: string) => {
    if (!Schema.is(CheckpointKind)(rawKind)) throw new InvalidRequest({ message: "Invalid checkpoint kind" })
    const id = routeId(
      { card: CardId, pack: PackId, hat: HatId, persona: PersonaId }[rawKind],
      rawId,
      { card: lib.cards.list, pack: lib.packs.list, hat: lib.hats.list, persona: lib.personas.list }[rawKind],
    )
    return { kind: rawKind, id }
  }

  const CheckpointsLive = HttpApiBuilder.group(TavernApi, "checkpoints", (h) =>
    h
      .handle("get", ({ params }) =>
        reply(() => {
          const { kind, id } = checkpointTarget(params.kind, params.id)
          return lib.checkpoints.get(kind, id)
        }),
      )
      .handle("mutate", ({ params, payload }) =>
        reply(() => {
          const { kind, id } = checkpointTarget(params.kind, params.id)
          return lib.checkpoints.mutate(kind, id, payload)
        }),
      ),
  )

  const PersonasLive = HttpApiBuilder.group(TavernApi, "personas", (h) =>
    h
      .handle("list", () => reply(() => lib.personas.list()))
      .handle("put", ({ params, payload }) =>
        reply(() => {
          const id = routeId(PersonaId, params.id, lib.personas.list)
          lib.personas.put({ id, ...payload })
          return lib.personas.list()
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(PersonaId, params.id, lib.personas.list)
          lib.personas.del(id)
          return lib.personas.list()
        }),
      ),
  )

  const HatsLive = HttpApiBuilder.group(TavernApi, "hats", (h) =>
    h
      .handle("list", () => reply(() => lib.hats.list()))
      .handle("put", ({ params, payload }) =>
        reply(() => {
          const id = routeId(HatId, params.id, lib.hats.list)
          lib.hats.put({ id, ...payload })
          return lib.hats.list()
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(HatId, params.id, lib.hats.list)
          lib.hats.del(id)
          return lib.hats.list()
        }),
      ),
  )

  const PacksLive = HttpApiBuilder.group(TavernApi, "packs", (h) =>
    h
      .handle("transfer", ({ payload }) => reply(() => lib.packs.transfer(payload)))
      .handle("list", () => reply(() => lib.packs.list()))
      .handleRaw("fork", ({ params, request }) =>
        Effect.gen(function* () {
          const raw = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
          return yield* reply(() => {
            const id = routeId(PackId, params.id, lib.packs.list)
            const body = parseJsonBody(raw || "{}", StrictForkBody)
            return lib.packs.fork(id, body.fallbackName)
          })
        }),
      )
      .handle("toggle", ({ params, payload }) =>
        reply(
          () =>
            lib.toggle("pack", routeId(PackId, params.id, lib.packs.list), payload) as {
              pack: ReturnType<typeof lib.packs.list>[number]
            },
        ),
      )
      .handle("put", ({ params, payload }) =>
        reply(() => {
          const id = routeId(PackId, params.id, lib.packs.list)
          lib.packs.put({ ...payload, id })
          return lib.packs.list()
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(PackId, params.id, lib.packs.list)
          lib.packs.del(id)
          return lib.packs.list()
        }),
      ),
  )

  const SecretsLive = HttpApiBuilder.group(TavernApi, "secrets", (h) =>
    h
      .handle("list", () => reply(() => lib.secrets.list()))
      .handle("add", ({ payload }) => reply(() => lib.secrets.add(payload)))
      .handle("value", ({ params }) =>
        reply(() => {
          const id = routeId(SecretId, params.id, lib.secrets.list)
          const value = lib.secrets.value(id)
          return value === undefined ? notFoundResponse("no such secret") : { value }
        }),
      )
      .handle("set", ({ params, payload }) =>
        reply(() => {
          const id = routeId(SecretId, params.id, lib.secrets.list)
          lib.secrets.set(id, payload)
          return lib.secrets.list()
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(SecretId, params.id, lib.secrets.list)
          lib.secrets.del(id)
          return lib.secrets.list()
        }),
      ),
  )

  const ProvidersLive = HttpApiBuilder.group(TavernApi, "providers", (h) =>
    h
      .handle("list", () => reply(() => lib.providers.list()))
      .handle("put", ({ params, payload }) =>
        reply(() => {
          const id = routeId(ProviderId, params.id, lib.providers.list)
          lib.providers.put({ id, ...payload })
          return lib.providers.list()
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(ProviderId, params.id, lib.providers.list)
          lib.providers.del(id)
          return lib.providers.list()
        }),
      )
      .handle("models", ({ params }) =>
        reply(async () => {
          const id = routeId(ProviderId, params.id, lib.providers.list)
          if (!lib.providers.list().some((p) => p.id === id)) return notFoundResponse(`no provider ${id}`)
          return await lib.providers.models(id)
        }, 502),
      )
      .handle("test", ({ params, payload }) =>
        reply(async () => {
          const id = routeId(ProviderId, params.id, lib.providers.list)
          if (!lib.providers.list().some((p) => p.id === id)) return notFoundResponse(`no provider ${id}`)
          return await lib.providers.test(id, payload.model)
        }),
      ),
  )

  const SettingsLive = HttpApiBuilder.group(TavernApi, "settings", (h) =>
    h
      .handle("modelNames", () => reply(() => lib.names()))
      .handle("proxy", () => reply(() => lib.network.read()))
      .handle("setProxy", ({ payload }) => reply(() => (lib.network.write(payload), lib.network.read())))
      .handle("decision", () => reply(() => lib.decision.read() ?? null))
      .handle("setDecision", ({ payload }) => reply(() => (lib.decision.write(payload), lib.decision.read() ?? null)))
      .handle("testDecision", () => reply(() => lib.decision.test()))
      .handle("routing", () => reply(() => lib.routing.read()))
      .handle("setRouting", ({ payload }) => reply(() => (lib.routing.write(payload), lib.routing.read()))),
  )

  const withMissingCardCheck = <A>(card: CardId, f: () => A): A => {
    try {
      return f()
    } catch (e) {
      if (!(e instanceof Refused) && !lib.cards.has(card))
        throw new Refused({ code: "no-card", message: `no card ${card}`, status: 404 })
      throw e
    }
  }

  const CardsLive = HttpApiBuilder.group(TavernApi, "cards", (h) =>
    h
      .handle("list", () => reply(() => lib.cards.list()))
      .handle("locals", () => reply(() => lib.locals.all()))
      .handle("create", ({ payload }) =>
        reply(() => ({ card: lib.cards.create(payload.title), cards: lib.cards.list() })),
      )
      .handle("freeChat", ({ payload }) =>
        reply(() => ({ card: lib.cards.ensureFreeChat(payload.title), cards: lib.cards.list() })),
      )
      .handle("link", ({ payload }) =>
        reply(async () => ({
          card: await lib.importLink(payload.url, { replace: payload.replace }),
          cards: lib.cards.list(),
        })),
      )
      .handle("view", ({ params }) => reply(() => lib.view(routeId(CardId, params.id)), 404))
      .handle("remove", ({ params }) =>
        reply(() => (lib.cards.remove(routeId(CardId, params.id)), lib.cards.list()), 404),
      )
      .handle("whole", ({ params }) =>
        reply(() => {
          const id = routeId(CardId, params.id)
          if (!lib.cards.has(id)) return notFoundResponse(`no card ${id}`, "no-card")
          return lib.cards.whole(id)
        }),
      )
      .handle("saveWhole", ({ params, payload }) =>
        reply(() => {
          const id = routeId(CardId, params.id)
          if (!lib.cards.has(id)) return notFoundResponse(`no card ${id}`, "no-card")
          return {
            card: lib.cards.save(id, payload.card, payload.rev),
            cards: lib.cards.list(),
            rev: lib.cards.whole(id).rev,
          }
        }),
      )
      .handle("local", ({ params }) =>
        reply(() => {
          const id = routeId(CardId, params.id)
          if (!lib.cards.has(id)) return notFoundResponse(`no card ${id}`, "no-card")
          return lib.locals.read(id)
        }),
      )
      .handle("setLocal", ({ params, payload }) =>
        reply(() => {
          const id = routeId(CardId, params.id)
          return withMissingCardCheck(id, () => lib.locals.write(id, payload))
        }),
      )
      .handle("setLocalPack", ({ params, payload }) =>
        reply(() => {
          const id = routeId(CardId, params.id)
          return withMissingCardCheck(id, () => lib.locals.pack(id, payload.pack, payload.reuseStory))
        }),
      )
      .handle("setLocalNames", ({ params, payload }) =>
        reply(() => {
          const id = routeId(CardId, params.id)
          return withMissingCardCheck(id, () => lib.locals.names(id, payload.names))
        }),
      )
      .handle("toggle", ({ params, payload }) => reply(() => lib.toggle("card", routeId(CardId, params.id), payload))),
  )

  const DepotsLive = HttpApiBuilder.group(TavernApi, "depots", (h) =>
    h
      .handle("list", () => reply(() => lib.depots.list()))
      .handle("add", ({ payload }) =>
        reply(async () => (await lib.depots.add(payload.location, { dirs }), lib.depots.list())),
      )
      .handle("view", ({ params }) => reply(() => lib.depots.view(routeId(DepotId, params.id))))
      .handle("remove", ({ params }) =>
        reply(() => (lib.depots.remove(routeId(DepotId, params.id)), lib.depots.list())),
      )
      .handle("pull", ({ params, payload }) =>
        reply(async () => ({
          card: await lib.depots.pull(routeId(DepotId, params.id), payload.entry, { replace: payload.replace }),
          cards: lib.cards.list(),
        })),
      ),
  )

  const AuthorLive = HttpApiBuilder.group(TavernApi, "author", (h) =>
    h
      .handle("compile", ({ payload }) => reply(() => lib.author.compile(payload)))
      .handle("sort", ({ payload }) => reply(() => lib.author.sort(payload)))
      .handle("review", ({ payload }) => reply(() => lib.author.review(payload)))
      .handle("preview", ({ payload }) => reply(() => lib.preview(payload))),
  )

  const StoryLive = HttpApiBuilder.group(TavernApi, "story", (h) =>
    h
      .handle("card", ({ headers }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => lib.view(lib.cardOf(story)!, story), 404)
      })
      .handle("context", ({ headers, query }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => {
          const s = lib.session(story)
          return s.activeContext(query.node === "root" ? null : readNode(query.node))
        }, 404)
      })
      .handle("nodes", ({ headers }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => lib.session(story).timeline())
      })
      .handle("dropNode", ({ headers, params }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => lib.drop(story, readNode(params.id)), 404)
      })
      .handle("nodeDetail", ({ headers, params }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => {
          const s = lib.session(story)
          const id = readNode(params.id)
          if (!s.log.nodes.has(id)) throw new InvalidRequest({ message: `no node ${id}` })
          return s.detail(id)
        }, 404)
      })
      .handle("nodeTrace", ({ headers, params }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => {
          const s = lib.session(story)
          const id = readNode(params.id)
          if (!s.log.nodes.has(id)) throw new InvalidRequest({ message: `no node ${id}` })
          return lib.trace(story, id)
        }, 404)
      })
      .handle("stop", ({ headers }) => {
        const story = requireStory(headers["x-tavern-story"])
        if (typeof story !== "number") return Effect.succeed(story)
        return reply(() => ({ stopped: lib.stop(story) }))
      }),
  )

  // Streaming SSE routes, file downloads, and raw YAML/JSON card uploads live on native HttpRouter.
  const RawRoutes = HttpRouter.addAll([
    HttpRouter.route("POST", "/", (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const story = requireStory(request.headers["x-tavern-story"])
        if (typeof story !== "number") return story
        const raw = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
        return yield* replyResponse(() => {
          lib.session(story)
          const action = parseJsonBody(raw, (u) => u)
          return streamResponse(lib.submit(story, action), undefined, keepaliveMs)
        })
      }),
    ),
    HttpRouter.route("GET", "/turn", (request: HttpServerRequest.HttpServerRequest) =>
      Effect.sync(() => {
        const story = requireStory(request.headers["x-tavern-story"])
        if (typeof story !== "number") return story
        try {
          lib.session(story)
        } catch (e) {
          return badHttp(e)
        }
        const at = lib.attach(story)
        if (!at) return HttpServerResponse.empty({ status: 204 })
        return streamResponse(at.events, ["attach", { phase: at.phase, draft: at.draft }], keepaliveMs)
      }),
    ),
    HttpRouter.route("POST", "/cards", (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const url = new URL(request.url, "http://tavern")
        if (url.search && url.search !== "?replace=1") return notFoundResponse()
        const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
        const replace = url.search === "?replace=1"
        return yield* replyResponse(() =>
          HttpServerResponse.jsonUnsafe({
            card: lib.cards.install(text, { via: "file" }, { replace }),
            cards: lib.cards.list(),
          }),
        )
      }),
    ),
    HttpRouter.route("GET", "/stories/:id/export.md", () =>
      Effect.gen(function* () {
        const { params } = yield* HttpRouter.RouteContext
        const id = Number(params["id"])
        if (!Schema.is(StoryId)(id)) return notFoundResponse("Invalid story ID")
        return yield* replyResponse(() => {
          const x = lib.stories.export(id)
          if (!x) return notFoundResponse(`no story ${id}`)
          return HttpServerResponse.text(markdown(x), {
            headers: {
              "content-type": "text/markdown; charset=utf-8",
              "content-disposition": disposition(x.story, "md"),
            },
          })
        })
      }),
    ),
    HttpRouter.route("GET", "/stories/:id/export.json", () =>
      Effect.gen(function* () {
        const { params } = yield* HttpRouter.RouteContext
        const id = Number(params["id"])
        if (!Schema.is(StoryId)(id)) return notFoundResponse("Invalid story ID")
        return yield* replyResponse(() => {
          const x = lib.stories.export(id)
          if (!x) return notFoundResponse(`no story ${id}`)
          return HttpServerResponse.text(JSON.stringify(backup(x), null, 2), {
            headers: {
              "content-type": "application/json",
              "content-disposition": disposition(x.story, "json"),
            },
          })
        })
      }),
    ),
    HttpRouter.route("GET", "/cards/:id/export.yaml", () =>
      Effect.gen(function* () {
        const { params } = yield* HttpRouter.RouteContext
        return yield* replyResponse(() => {
          const id = routeId(CardId, params["id"] ?? "")
          const exported = lib.cards.file(id)
          const bytes = encoder.encode(exported.text)
          return HttpServerResponse.uint8Array(bytes, {
            headers: {
              "content-length": String(bytes.byteLength),
              "content-type": "application/yaml; charset=utf-8",
              "content-disposition": cardDisposition(exported.card),
            },
          })
        }, 404)
      }),
    ),
  ])

  const ApiLayer = HttpApiBuilder.layer(TavernApi).pipe(
    Layer.provide(
      Layer.mergeAll(
        HostLive,
        StoriesLive,
        CheckpointsLive,
        PersonasLive,
        HatsLive,
        PacksLive,
        SecretsLive,
        ProvidersLive,
        SettingsLive,
        CardsLive,
        DepotsLive,
        AuthorLive,
        StoryLive,
      ),
    ),
  )

  const AppLayer = Layer.merge(ApiLayer, RawRoutes).pipe(
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(Path.layer),
  )

  const { handler } = HttpRouter.toWebHandler(AppLayer, {
    disableLogger: true,
    routerConfig: { maxParamLength: 4096 },
  })

  return async (request: Request): Promise<Response> => {
    try {
      const at = new URL(request.url)
      try {
        decodeURIComponent(at.pathname)
      } catch (e) {
        if (!(e instanceof URIError)) throw e
        return badWeb(new InvalidRequest({ message: "Invalid URL encoding" }))
      }
      const method = request.method
      let forwarded = request
      if (method !== "GET" && method !== "HEAD") {
        const limit = isCardBodyRoute(method, at.pathname) ? CARD_BYTES : 1 << 20
        const bytes = await readLimitedBytes(request, limit)
        const headers = new Headers(request.headers)
        const bodyBytes =
          bytes.byteLength === 0 && defaultsEmptyJsonObject(method, at.pathname) ? encoder.encode("{}") : bytes
        if (!isRawTextRoute(method, at.pathname) && bodyBytes.byteLength > 0) {
          headers.set("content-type", "application/json")
        }
        headers.set("content-length", String(bodyBytes.byteLength))
        forwarded = new Request(request.url, {
          method,
          headers,
          ...(bodyBytes.byteLength > 0 ? { body: bodyBytes as BodyInit } : {}),
          signal: request.signal,
        })
      }
      const response = await handler(forwarded)
      const isJson = response.headers.get("content-type")?.includes("application/json") ?? false
      if (!isJson && (response.status === 404 || response.status === 405)) {
        return json(404, { code: "not-found", message: "not found" })
      }
      if (!isJson && response.status === 400) {
        return json(400, { code: "rejected", message: "Invalid request" })
      }
      return response
    } catch (e) {
      return badWeb(e)
    }
  }
}

const MIN_GZIP_BYTES = 1024
/** An explicit gzip preference takes precedence over the wildcard. */
const acceptsGzip = (value: string): boolean => {
  let wildcard = false
  for (const entry of value.toLowerCase().split(",")) {
    const [name, weight] = entry.trim().split(/\s*;\s*/)
    const accepted =
      weight === undefined ||
      (/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(weight) && Number(weight.split("=")[1]) > 0)
    if (name === "gzip") return accepted
    if (name === "*") wildcard = accepted
  }
  return wildcard
}
/** Text bodies go out gzipped to a client that takes it: a preview or a client chunk is a quarter of its size, which
 *  a phone on another machine's Wi-Fi feels and loopback does not. The turn stream stays raw: gzip would hold its
 *  events back until a block fills. */
const gzipped =
  (fetch: Wire): Wire =>
  async (request) => {
    const response = await fetch(request)
    const type = response.headers.get("content-type") ?? ""
    if (
      !/^(text\/(?!event-stream)|application\/(?:json|yaml|javascript)\b|image\/svg\+xml\b)/i.test(type) ||
      response.headers.has("content-encoding")
    )
      return response

    const headers = new Headers(response.headers)
    if (
      !headers
        .get("vary")
        ?.split(",")
        .some((token) => ["*", "accept-encoding"].includes(token.trim().toLowerCase()))
    )
      headers.append("vary", "Accept-Encoding")
    const init = { status: response.status, statusText: response.statusText, headers }
    if (request.method === "HEAD" || response.status === 204 || response.status === 304) {
      void response.body?.cancel()
      return new Response(null, init)
    }
    const body = response.body
    if (!body || !acceptsGzip(request.headers.get("accept-encoding") ?? "")) return new Response(body, init)

    const length = headers.get("content-length")
    if (length !== null) {
      if (Number(length) < MIN_GZIP_BYTES) return new Response(body, init)
    } else {
      // Probe only the prefix for responses without a known byte length.
      const probe = response.clone().body!.getReader()
      let bytes = 0
      try {
        while (bytes < MIN_GZIP_BYTES) {
          const next = await probe.read()
          if (next.done) return new Response(response.body, init)
          bytes += next.value.byteLength
        }
      } finally {
        void probe.cancel()
      }
    }
    headers.set("content-encoding", "gzip")
    headers.delete("content-length")
    return new Response(response.body.pipeThrough(new CompressionStream("gzip")), init)
  }
/** A turn can spend longer than the default HTTP idle timeout waiting for the model. */
export const listen = (fetch: Wire, hostname: string, port: number) =>
  Bun.serve({
    fetch: gzipped(fetch),
    hostname,
    port,
    development: false,
    idleTimeout: 0,
    maxRequestBodySize: CARD_BYTES + SLACK,
  })

const types: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript",
  css: "text/css",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  ico: "image/x-icon",
  woff2: "font/woff2",
}
/** The whole tavern on one port, what a phone runs: the session's wire under /api (the prefix stripped, as Vite's
 *  mount does), and under everything else the client build (`vp build` → packages/client/dist): a path with an
 *  extension is that file (hashed assets cached for good) or a 404, any other path is index.html, the client's own.
 *  Without dist, only /api is served. */
export const app = (api: Wire, dist?: string): Wire => {
  const root = dist && resolve(dist)
  const text = (status: number, s: string, headers?: Record<string, string>) =>
    new Response(encoder.encode(s), { status, ...(headers && { headers }) })
  return async (request: Request): Promise<Response> => {
    const at = new URL(request.url)
    if (at.pathname === "/api" || at.pathname.startsWith("/api/")) {
      return api(
        new Request(new URL((at.pathname.slice(4) || "/") + at.search, request.url), {
          method: request.method,
          headers: request.headers,
          signal: request.signal,
          ...(request.body && { body: request.body, duplex: "half" }),
        }),
      )
    }
    if (!root) return text(404, "not found")
    let path: string
    try {
      path = decodeURIComponent(at.pathname)
    } catch {
      return text(400, "bad path")
    }
    if (path.includes("\0")) return text(400, "bad path")
    const file = resolve(root, `.${path}`)
    const page = !extname(path) || !file.startsWith(root + sep)
    const asset = page ? join(root, "index.html") : file
    const content = Bun.file(asset)
    if (await content.exists()) {
      return new Response(content, {
        headers: {
          "content-length": String(content.size),
          "content-type": types[extname(asset).slice(1)] ?? "application/octet-stream",
          "cache-control": page ? "no-cache" : "public, max-age=31536000, immutable",
        },
      })
    }
    return text(404, page ? "no client build: vp build in packages/client" : "not found", {
      "content-type": "text/plain",
    })
  }
}
