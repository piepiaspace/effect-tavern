// JSON routes follow TavernApi. Native routes handle streams, uploads and downloads on the same Wire.
import { ForkPayload, TavernApi } from "@effect-tavern/runtime/src/api.ts"
import {
  CardId,
  DepotId,
  HatId,
  NodeId,
  ObjectId,
  PackId,
  PersonaId,
  ProviderId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import { makeExternalMcpLive } from "./serve-external-mcp.ts"
import { makeThemesLive } from "./serve-themes.ts"
import { capabilityDoors } from "./serve-capabilities.ts"
import { chatDoors } from "./serve-chats.ts"
import { checkpointDoors, writesDoors } from "./serve-writes.ts"
import { storybookParseRoute } from "./serve-storybook.ts"
import { cardFileRoutes } from "./serve-cards.ts"
import { BUNDLE_UPLOAD_BYTES, CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { Etag, HttpPlatform, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { version } from "./cli/config.ts"
import { InvalidRequest, Refused } from "./errors.ts"
import { backup, disposition, markdown } from "./export.ts"
import { diagnose, publicFailure } from "./failure.ts"
import { ifNoneMatchMatches } from "./http-etag.ts"
import type { Library } from "./library.ts"
import { readInput, routeId } from "./request-input.ts"
import {
  attachPreReadBody,
  clearPreReadBody,
  KEEPALIVE_MS,
  readLimitedBytes,
  SLACK,
  sseFrames,
  streamResponse,
  takePreReadBody,
} from "./serve-body.ts"
import { RunOver } from "@effect-tavern/runtime/src/run-gate.ts"
import type { Wire } from "./wire.ts"

export { KEEPALIVE_MS, SLACK, sseFrames }

const TURN_UPLOAD_BYTES = 16 << 20

const isTurnBodyRoute = (method: string, pathname: string): boolean =>
  method === "POST" && (pathname === "/" || /^\/chats(\/\d+\/commands)?$/.test(pathname))

const isCardBodyRoute = (method: string, pathname: string): boolean =>
  (method === "POST" &&
    /^\/(cards|storybook\/parse|preview|author\/(compile|sort|review)|capabilities\/.+)$/.test(pathname)) ||
  (method === "PUT" && /^\/cards\/[^/]+\/whole$/.test(pathname))

const defaultsEmptyJsonObject = (method: string, pathname: string): boolean =>
  method === "POST" &&
  (pathname === "/cards/new" || /^\/packs\/[^/]+\/fork$/.test(pathname) || /^\/providers\/[^/]+\/test$/.test(pathname))

const isRawTextRoute = (method: string, pathname: string): boolean =>
  method === "POST" && (pathname === "/cards" || pathname === "/storybook/parse")

const StrictForkBody = Schema.decodeUnknownSync(ForkPayload, { onExcessProperty: "error" })

const encoder = new TextEncoder()
const json = (status: number, v: unknown) => {
  const bytes = encoder.encode(JSON.stringify(v))
  return new Response(bytes, {
    status,
    headers: { "content-type": "application/json", "content-length": String(bytes.byteLength) },
  })
}

export interface HandleOptions {
  /** A local directory may be added as a card library: only where the caller is the person at the terminal (a
   *  command that opened the library itself), never on a listener. */
  dirs?: boolean
  /** Every stage runs on the scripted model (MODEL=fake): said on GET /host. */
  scripted?: boolean
  /** The page is served beside the API: said on GET /host. */
  page?: boolean
  mcp?: boolean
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

/** A `/stories/:id` handler on its story's id; a path id that cannot name a story is a 404. */
const storyRoute = <A, E, R>(raw: string, handle: (id: StoryId) => Effect.Effect<A, E, R>) => {
  const id = Number(raw)
  return Schema.is(StoryId)(id) ? handle(id) : Effect.succeed(notFoundResponse("Invalid story ID"))
}

export const handle = (
  lib: Library,
  { dirs = false, scripted = false, page = false, mcp, keepaliveMs = KEEPALIVE_MS }: HandleOptions = {},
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

  const stories = (asked: StoryId | undefined, current?: StoryId) => {
    const rows = lib.stories.list()
    const named = current ?? (asked !== undefined && rows.some((r) => r.id === asked) ? asked : undefined)
    return { current: named ?? rows[0]?.id ?? null, stories: rows }
  }

  const requireStory = (header: string | undefined): StoryId | HttpServerResponse.HttpServerResponse => {
    const asked = storyFromHeader(header)
    if (asked === undefined || !lib.exists(asked)) return notFoundResponse(`no story ${asked ?? ""}`.trim())
    return asked
  }

  type Named = { readonly "x-tavern-story"?: string | undefined }
  /** A request about the story it names. */
  const onStory = <A>(
    headers: Named,
    f: (story: StoryId, s: () => ReturnType<typeof lib.session>) => A,
    status = 400,
  ) => {
    const story = requireStory(headers["x-tavern-story"])
    return typeof story === "number" ? reply(() => f(story, () => lib.session(story)), status) : Effect.succeed(story)
  }
  /** A request about one node of the story it names. */
  const onNode = <A>(
    headers: Named,
    params: { readonly id: string },
    f: (at: { story: StoryId; s: ReturnType<typeof lib.session>; id: NodeId }) => A,
    status = 404,
  ) =>
    onStory(
      headers,
      (story, session) => {
        const s = session()
        const id = readNode(params.id)
        return s.log.nodes.has(id) ? f({ story, s, id }) : notFoundResponse(`no node ${id}`)
      },
      status,
    )

  const HostLive = HttpApiBuilder.group(TavernApi, "host", (h) =>
    h.handle("get", () => Effect.succeed({ version, scripted, page, pid: process.pid, mcp })),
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
      .handle("update", ({ params, headers }) =>
        storyRoute(params.id, (id) =>
          reply(() => {
            if (!lib.exists(id)) return notFoundResponse(`no story ${id}`)
            return stories(storyFromHeader(headers["x-tavern-story"]), id)
          }),
        ),
      )
      .handle("patch", ({ params, payload }) =>
        storyRoute(params.id, (id) => reply(() => ({ story: lib.stories.patch(id, payload) }))),
      )
      .handle("remove", ({ params, headers }) =>
        storyRoute(params.id, (id) =>
          reply(() => {
            if (!lib.exists(id)) return notFoundResponse(`no story ${id}`)
            lib.stories.del(id)
            return stories(storyFromHeader(headers["x-tavern-story"]))
          }, 409),
        ),
      )
      .handle("removeAttachment", ({ params }) =>
        storyRoute(params.id, (id) =>
          reply(() => {
            const hash = params.hash
            if (!Schema.is(ObjectId)(hash)) return notFoundResponse(`story ${id} has no attachment ${hash}`)
            return (
              lib.stories.removeAttachment(id, readNode(params.node), hash) ??
              notFoundResponse(`story ${id} has no attachment ${hash}`)
            )
          }),
        ),
      ),
  )

  const CheckpointsLive = checkpointDoors(lib, reply)
  const PersonasLive = HttpApiBuilder.group(TavernApi, "personas", (h) =>
    h
      .handle("list", () => reply(() => lib.personas.list()))
      .handle("put", ({ params, payload: { rev, ...body } }) =>
        reply(() => lib.personas.put({ id: routeId(PersonaId, params.id, lib.personas.list), ...body }, rev)),
      )
      .handle("remove", ({ params }) =>
        reply(() => lib.personas.delAndList(routeId(PersonaId, params.id, lib.personas.list))),
      ),
  )
  const ThemesLive = makeThemesLive(lib, reply, routeId)

  const HatsLive = HttpApiBuilder.group(TavernApi, "hats", (h) =>
    h
      .handle("list", () => reply(() => lib.hats.list()))
      .handle("put", ({ params, payload: { rev, ...body } }) =>
        reply(() => {
          const id = routeId(HatId, params.id, lib.hats.list)
          return lib.hats.put({ id, ...body }, rev)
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
        reply(() => lib.toggle("pack", routeId(PackId, params.id, lib.packs.list), payload)),
      )
      .handle("put", ({ params, payload: { rev, ...body } }) =>
        reply(() => {
          const id = routeId(PackId, params.id, lib.packs.list)
          return lib.packs.put({ ...body, id }, rev)
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(PackId, params.id, lib.packs.list)
          return lib.packs.delAndList(id)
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
      .handle("put", ({ params, payload: { rev, ...body } }) =>
        reply(() => {
          const id = routeId(ProviderId, params.id, lib.providers.list)
          lib.providers.put({ id, ...body }, rev)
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
          if (!lib.providers.get(id)) return notFoundResponse(`no provider ${id}`)
          return await lib.providers.models(id)
        }, 502),
      )
      .handle("test", ({ params, payload }) =>
        reply(async () => {
          const id = routeId(ProviderId, params.id, lib.providers.list)
          if (!lib.providers.get(id)) return notFoundResponse(`no provider ${id}`)
          return await lib.providers.test(id, payload.model)
        }),
      ),
  )

  const SettingsLive = HttpApiBuilder.group(TavernApi, "settings", (h) =>
    h
      .handle("modelNames", ({ request }) =>
        reply(() => {
          const table = lib.names()
          if (!table.version) return table
          const etag = `"names-${table.version}"`
          const cacheHeaders = { etag, "cache-control": "no-cache" }
          if (ifNoneMatchMatches(request.headers["if-none-match"], etag))
            return HttpServerResponse.empty({ status: 304, headers: cacheHeaders })
          return HttpServerResponse.jsonUnsafe(table, { headers: cacheHeaders })
        }),
      )
      .handle("pullModelNames", () => reply(() => lib.pullNames(), 502))
      .handle("proxy", () => reply(() => lib.network.read()))
      .handle("setProxy", ({ payload }) => reply(() => (lib.network.write(payload), lib.network.read())))
      .handle("decision", () => reply(() => lib.decision.read() ?? null))
      .handle("setDecision", ({ payload }) => reply(() => (lib.decision.write(payload), lib.decision.read() ?? null)))
      .handle("testDecision", () => reply(() => lib.decision.test()))
      .handle("routing", () => reply(() => lib.routing.read()))
      .handle("budget", () => reply(() => lib.budget()))
      .handle("setRouting", ({ payload: { rev, ...body } }) =>
        reply(() => (lib.routing.write(body, rev), lib.routing.read())),
      )
      .handle("outside", () => reply(() => lib.outside.settings.read()))
      .handle("setOutside", ({ payload }) => reply(() => lib.outside.settings.write(payload)))
      .handle("storage", () => reply(() => lib.storage.stats()))
      .handle("reclaimStorage", ({ payload }) => reply(() => lib.storage.reclaim(payload))),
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
      .handle("create", ({ payload }) => reply(() => lib.cards.createWithList(payload.title)))
      .handle("link", ({ payload }) =>
        reply(async () => ({
          card: await lib.importLink(payload.url, { replace: payload.replace }),
          cards: lib.cards.list(),
        })),
      )
      .handle("view", ({ params }) => reply(() => lib.view(routeId(CardId, params.id)), 404))
      .handle("remove", ({ params }) => reply(() => lib.cards.removeWithList(routeId(CardId, params.id)), 404))
      .handle("whole", ({ params }) => reply(() => lib.cards.whole(routeId(CardId, params.id))))
      .handle("saveWhole", ({ params, payload }) =>
        reply(() => lib.cards.saveWhole(routeId(CardId, params.id), payload.card, payload.rev)),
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
      // one read for the story, its card and its rows (library.ts `storyView`); a story not here is its 404
      .handle("card", ({ headers }) => {
        const story = storyFromHeader(headers["x-tavern-story"])
        if (story === undefined) return Effect.succeed(notFoundResponse("no story"))
        return reply(() => lib.storyView(story))
      })
      .handle("context", ({ headers, query }) =>
        onStory(headers, (_, s) => s().activeContext(query.node === "root" ? null : readNode(query.node)), 404),
      )
      .handle("nodes", ({ headers, request }) =>
        onStory(headers, (story, session) => {
          const s = session()
          // named by its story: one URL serves them all, and a browser offers one story's tag when it asks for another
          const etag = `"story-${story}-rev-${s.revision()}-v${lib.configVersion()}"`
          const cacheHeaders = { etag, "cache-control": "no-cache", vary: "x-tavern-story" }
          if (ifNoneMatchMatches(request.headers["if-none-match"], etag))
            return HttpServerResponse.empty({ status: 304, headers: cacheHeaders })
          return HttpServerResponse.jsonUnsafe(s.timeline(), { headers: cacheHeaders })
        }),
      )
      .handle("nodeDetail", ({ headers, params }) => onNode(headers, params, ({ s, id }) => s.detail(id)))
      .handle("nodeTrace", ({ headers, params }) => onNode(headers, params, ({ story, id }) => lib.trace(story, id)))
      .handle("nodeNote", ({ headers, params, query }) => onNode(headers, params, ({ s, id }) => s.note(id, query.key)))
      .handle("stop", ({ headers, query }) => onStory(headers, (story) => ({ stopped: lib.stop(story, query.runId) })))
      .handle("previewAct", ({ headers, payload }) =>
        onStory(headers, (_, s) => s().previewAct(payload.action, payload)),
      ),
  )

  const Capabilities = capabilityDoors(lib, { scripted, keepaliveMs, badHttp, sse: sseFrames })
  const Chats = chatDoors(lib, { reply, stream: (frames) => streamResponse(frames, undefined, keepaliveMs) })

  const exportStoryRoute = (
    ext: "md" | "json",
    contentType: string,
    format: (x: NonNullable<ReturnType<Library["stories"]["export"]>>) => string,
  ) =>
    HttpRouter.route("GET", `/stories/:id/export.${ext}`, () =>
      Effect.gen(function* () {
        const { params } = yield* HttpRouter.RouteContext
        const id = Number(params["id"])
        if (!Schema.is(StoryId)(id)) return notFoundResponse("Invalid story ID")
        return yield* reply(() => {
          const x = lib.stories.export(id)
          if (!x) return notFoundResponse(`no story ${id}`)
          return HttpServerResponse.text(format(x), {
            headers: { "content-type": contentType, "content-disposition": disposition(x.story, ext) },
          })
        })
      }),
    )

  // Streaming SSE routes, file downloads, and raw YAML/JSON card uploads live on native HttpRouter.
  const RawRoutes = HttpRouter.addAll([
    HttpRouter.route("POST", "/", (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const story = requireStory(request.headers["x-tavern-story"])
        if (typeof story !== "number") return story
        const raw = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
        return yield* reply(() => {
          lib.session(story)
          const action = parseJsonBody(raw, (u) => u)
          try {
            return streamResponse(lib.submit(story, action), undefined, keepaliveMs)
          } catch (e) {
            if (e instanceof RunOver) return HttpServerResponse.empty({ status: 204 }) // a skip for a run gone: nothing
            throw e
          }
        })
      }),
    ),
    HttpRouter.route("GET", "/turn", (request: HttpServerRequest.HttpServerRequest) =>
      Effect.sync(() => {
        const story = requireStory(request.headers["x-tavern-story"])
        if (typeof story !== "number") return story
        let s: ReturnType<typeof lib.session>
        try {
          s = lib.session(story)
        } catch (e) {
          return badHttp(e)
        }
        const at = lib.attach(story)
        if (!at)
          return HttpServerResponse.empty({
            status: 204,
            headers: { "x-tavern-revision": s.revision() },
          })
        const { events, detach, ...snapshot } = at // the run's id, its phase, its node once on one, its draft
        return streamResponse(events, ["attach", snapshot], keepaliveMs, detach)
      }),
    ),
    exportStoryRoute("md", "text/markdown; charset=utf-8", markdown),
    exportStoryRoute("json", "application/json", (x) => JSON.stringify(backup(x), null, 2)),
    HttpRouter.route("GET", "/stories/:id/attachments/:hash", (request: HttpServerRequest.HttpServerRequest) =>
      Effect.flatMap(HttpRouter.RouteContext, ({ params }) =>
        storyRoute(params["id"] ?? "", (id) =>
          reply(() => {
            const hash = params["hash"] ?? ""
            if (!Schema.is(ObjectId)(hash)) return notFoundResponse(`story ${id} names no attachment ${hash}`)
            const etag = `"${hash}"`
            const cacheHeaders = { etag, "cache-control": "private, max-age=31536000, immutable" }
            if (ifNoneMatchMatches(request.headers["if-none-match"], etag)) {
              if (!lib.stories.hasAttachment(id, hash))
                return notFoundResponse(`story ${id} names no attachment ${hash}`)
              return HttpServerResponse.empty({ status: 304, headers: cacheHeaders })
            }
            const body = lib.stories.attachment(id, hash)
            if (body === undefined) return notFoundResponse(`story ${id} names no attachment ${hash}`)
            return HttpServerResponse.text(body, {
              headers: { "content-type": "text/plain; charset=utf-8", ...cacheHeaders },
            })
          }),
        ),
      ),
    ),
    storybookParseRoute(reply),
    ...cardFileRoutes(lib, reply, (raw) => routeId(CardId, raw), takePreReadBody),
    ...Capabilities.routes,
    ...Chats.routes,
  ])

  const ApiLayer = HttpApiBuilder.layer(TavernApi).pipe(
    Layer.provide(
      Layer.mergeAll(
        HostLive,
        StoriesLive,
        CheckpointsLive,
        PersonasLive,
        ThemesLive,
        makeExternalMcpLive(lib, reply),
        HatsLive,
        PacksLive,
        SecretsLive,
        ProvidersLive,
        SettingsLive,
        CardsLive,
        DepotsLive,
        AuthorLive,
        StoryLive,
        Capabilities.live,
        Chats.live,
        writesDoors(lib, reply),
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
      let preRead = false
      if (method !== "GET" && method !== "HEAD") {
        const isCardUpload = method === "POST" && at.pathname === "/cards"
        const limit = isCardUpload
          ? BUNDLE_UPLOAD_BYTES
          : isTurnBodyRoute(method, at.pathname)
            ? TURN_UPLOAD_BYTES
            : isCardBodyRoute(method, at.pathname)
              ? CARD_BYTES
              : 1 << 20
        const bytes = await readLimitedBytes(request, limit)
        const headers = new Headers(request.headers)
        const bodyBytes =
          bytes.byteLength === 0 && defaultsEmptyJsonObject(method, at.pathname) ? encoder.encode("{}") : bytes
        if (!isRawTextRoute(method, at.pathname) && bodyBytes.byteLength > 0) {
          headers.set("content-type", "application/json")
        }
        headers.set("content-length", String(bodyBytes.byteLength))
        if (isCardUpload) {
          // Pass the single buffered Uint8Array directly to POST /cards without cloning it into a new Request body.
          forwarded = new Request(request.url, { method, headers, signal: request.signal })
          attachPreReadBody(forwarded, bodyBytes)
          preRead = true
        } else {
          forwarded = new Request(request.url, {
            method,
            headers,
            ...(bodyBytes.byteLength > 0 ? { body: bodyBytes as BodyInit } : {}),
            signal: request.signal,
          })
        }
      }
      const response = preRead
        ? await handler(forwarded).finally(() => {
            clearPreReadBody(forwarded)
          })
        : await handler(forwarded)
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
