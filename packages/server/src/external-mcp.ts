import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import {
  ExternalMcpId,
  ExternalMcpTool,
  foreignToolName,
  type ExternalMcpServer,
  type ExternalMcpPayload,
  type ExternalTools,
  type ExternalMcpProblemCode,
} from "@effect-tavern/runtime/src/external-mcp.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { MEDIA_FORMATS } from "@effect-tavern/runtime/src/media.ts"
import { hashBytes, hashUtf8, wellFormedText } from "@effect-tavern/runtime/src/storage.ts"
import { Context, Effect, Exit, Layer, RcMap, Schema, Scope } from "effect"
import { McpClient, McpProtocol, McpSchema, type McpClientError as Errors } from "effect/ai"
import { FetchHttpClient, HttpClient } from "effect/http"
import { version } from "./cli/config.ts"
import type { Data } from "./data.ts"
import { InvalidRequest } from "./errors.ts"
import type { LeasedMediaCas } from "./media-cas.ts"
import { mediaUrl } from "./serve-media.ts"
import { bypass } from "./proxy-host.ts"

// @effect-diagnostics-next-line experimentalApiUsage:off
type McpClientError = Errors.McpClientError
// @effect-diagnostics-next-line experimentalApiUsage:off
type Session = McpClient.McpClient
const protocols = [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26]
type Endpoint = Pick<ExternalMcpServer, "id" | "url" | "secret" | "header" | "proxy">
const keyOf = ({ id, url, secret, header, proxy }: Endpoint) => JSON.stringify({ id, url, secret, header, proxy })
const revision = (s: ExternalMcpServer) => hashUtf8(JSON.stringify([keyOf(s), s.off, s.trusted, s.listing?.tools]))
const canNegotiate = ({ reason: r }: McpClientError) =>
  r._tag === "ProtocolError" ||
  r._tag === "UnsupportedError" ||
  (r._tag === "HttpError" && r.status >= 400 && r.status < 500 && ![401, 403, 407, 408, 429].includes(r.status))
const problem = ({ reason: r }: McpClientError): typeof ExternalMcpProblemCode.Type => {
  if (r._tag === "TimeoutError" || (r._tag === "HttpError" && r.status === 408)) return "timeout"
  if (r._tag === "HttpError" && [401, 403, 407].includes(r.status)) return "unauthorized"
  if (
    r._tag === "TransportError" ||
    r._tag === "ClosedError" ||
    (r._tag === "HttpError" && (r.status >= 500 || r.status === 429))
  )
    return "unreachable"
  return "not-mcp"
}
const failure = (code: string, message = code) => ({ code, message })
const redact = (value: Schema.Json, secret: string | undefined): Schema.Json => {
  if (!secret) return value
  if (typeof value === "string") return value.replaceAll(secret, "[secret]")
  if (Array.isArray(value)) return value.map((v) => redact(v, secret))
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k.replaceAll(secret, "[secret]"), redact(v, secret)]),
    )
  return value
}

export const externalMcpRegistry = (
  data: Data,
  media: LeasedMediaCas,
  network: (c: { proxy?: string | false }) => Fetch,
) => {
  const store = data.externalMcp
  const secretOf = (s: Endpoint) => (s.secret ? data.secrets.get(s.secret)?.value : undefined)
  const scope = Scope.makeUnsafe()
  const versions = new Map<string, string>()
  const connect = (key: string) =>
    Effect.gen(function* () {
      const endpoint = JSON.parse(key) as Endpoint
      const local = bypass(new URL(endpoint.url), "")
      const send = network(local ? { proxy: false } : endpoint)
      // The vault and install-level proxy are read again on every request, including legacy session shutdown.
      const fetch: Fetch = async (input, init) => {
        const headers = new Headers(init?.headers)
        if (endpoint.secret) {
          const token = secretOf(endpoint)
          if (!token) return new Response(null, { status: 401 })
          headers.set(endpoint.header ?? "Authorization", endpoint.header ? token : "Bearer " + token)
        }
        return send(input, { ...init, headers, redirect: "error", credentials: "omit" })
      }
      const http = FetchHttpClient.layer.pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)),
        Layer.provide(Layer.succeed(HttpClient.TracerPropagationEnabled, false)),
      )
      const preferred = versions.get(key) ?? store.get(endpoint.id)?.listing?.protocol
      const order = protocols.toSorted(
        (a, b) => Number(b.protocolVersion === preferred) - Number(a.protocolVersion === preferred),
      )
      const parent = yield* Scope.Scope
      const negotiate = (index: number): Effect.Effect<Session, McpClientError> =>
        Effect.gen(function* () {
          const protocol = order[index]
          const attempt = yield* Scope.fork(parent)
          // @effect-diagnostics-next-line experimentalApiUsage:off
          const layer = McpClient.layerHttp({
            url: endpoint.url,
            name: "effect-tavern",
            version,
            protocol,
            timeout: "15 seconds",
            maxMessageBytes: 32 * 1024 * 1024,
          }).pipe(Layer.provide(http))
          const result = yield* Effect.result(Layer.buildWithScope(layer, attempt))
          if (result._tag === "Success") {
            versions.set(key, protocol.protocolVersion)
            // @effect-diagnostics-next-line experimentalApiUsage:off
            return Context.get(result.success, McpClient.McpClient)
          }
          const error = result.failure
          yield* Scope.close(attempt, Exit.fail(error))
          return yield* index + 1 < order.length && canNegotiate(error) ? negotiate(index + 1) : Effect.fail(error)
        })
      return yield* negotiate(0)
    })
  const pool = Effect.runSync(RcMap.make({ lookup: connect, idleTimeToLive: "5 minutes" }).pipe(Scope.provide(scope)))
  const use = <A>(s: Endpoint, work: (m: Session) => Effect.Effect<A, McpClientError>) => {
    const key = keyOf(s)
    // RcMap retains failed acquisitions too. Let the next explicit request reconnect immediately.
    const once = RcMap.get(pool, key).pipe(
      Effect.tapError(() => RcMap.invalidate(pool, key)),
      Effect.flatMap(work),
      Effect.scoped,
    )
    return once.pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "ClosedError" && e.reason.sessionExpired === true,
        () => RcMap.invalidate(pool, key).pipe(Effect.andThen(once)),
      ),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    )
  }
  const known = (id: string) => {
    const s = store.get(id)
    if (!s) throw new InvalidRequest({ message: "Unknown external MCP server " + id })
    return s
  }
  const refresh = async (id: string): Promise<ExternalMcpServer> => {
    const s = known(id)
    const secret = secretOf(s)
    const result = await Effect.runPromise(
      use(s, (m) => m.listTools().pipe(Effect.map((tools) => ({ tools, protocol: m.protocolVersion })))).pipe(
        Effect.mapError(problem),
        Effect.flatMap(({ tools, protocol }) =>
          Effect.try({
            try: () => {
              const seen = new Set<string>()
              const listing = tools.map((t) => {
                const tool = Schema.decodeUnknownSync(ExternalMcpTool)(
                  redact(
                    {
                      name: t.name,
                      inputSchema: t.inputSchema,
                      ...(t.title !== undefined && { title: t.title }),
                      ...(t.description !== undefined && { description: t.description }),
                      ...(t.annotations?.readOnlyHint !== undefined && { readOnlyHint: t.annotations.readOnlyHint }),
                    } as Schema.Json,
                    secret,
                  ),
                )
                // Redaction must never turn a descriptor into an invalid or differently named callable.
                if (seen.has(tool.name) || tool.name !== t.name) throw new Error("invalid tool listing")
                Schema.decodeUnknownSync(McpSchema.Tool)(tool)
                seen.add(tool.name)
                return tool
              })
              if (!wellFormedText(JSON.stringify(listing))) throw new Error("invalid tool listing")
              return { tools: listing, protocol, at: Date.now() }
            },
            catch: () => "not-mcp" as const,
          }),
        ),
        Effect.result,
      ),
    )
    // No await between the compare and write. Preserve edits to name, trust and disabled tools.
    const current = known(id)
    if (keyOf(current) !== keyOf(s)) return current
    const { problem: _problem, ...clean } = current
    const next =
      result._tag === "Success"
        ? { ...clean, listing: result.success }
        : { ...current, problem: { code: result.failure, at: Date.now() } }
    store.put(next)
    return next
  }
  const active = new Set<string>()
  const content = (result: McpSchema.CallToolResult, lease: string, story: StoryId, secret: string | undefined) =>
    Effect.gen(function* () {
      const text = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n")
      if (result.isError)
        return yield* Effect.fail(failure("tool_error", redact(text || "External tool failed", secret) as string))
      const mediaHashes: string[] = []
      const refs: Schema.Json[] = []
      yield* Effect.forEach(
        result.content,
        (c) =>
          Effect.gen(function* () {
            if (c.type !== "image" && c.type !== "audio") return
            const ext = Object.entries(MEDIA_FORMATS).find(([, v]) => v.kind === c.type && v.mime === c.mimeType)?.[0]
            if (!ext) {
              refs.push({ unsupported: c.type, bytes: c.data.byteLength })
              return
            }
            const hash = hashBytes(c.data)
            yield* Effect.tryPromise({
              try: async () => {
                await media.acquire(hash)
                try {
                  await media.put(hash, c.data)
                  data.media.stage(lease, story, { hash, ext, mime: c.mimeType, bytes: c.data.byteLength })
                  active.add(lease)
                } finally {
                  media.release([hash])
                }
              },
              catch: () => failure("media_error", "Cannot store external media"),
            }).pipe(Effect.uninterruptible)
            mediaHashes.push(hash)
            refs.push({ uri: mediaUrl(hash, ext), mimeType: c.mimeType })
          }),
        { discard: true },
      )
      const value = redact((result.structuredContent ?? text) as Schema.Json, secret)
      return { value: refs.length ? { media: refs, ...(value !== "" && { value }) } : value, mediaHashes }
    })
  const forStory = (story: () => StoryId | undefined): ExternalTools => ({
    release: (lease) => {
      if (active.delete(lease)) data.media.finish(lease)
    },
    offer: (ids) =>
      (() => {
        const all = new Map(store.list().map((s) => [s.id, s]))
        return [...new Set(ids)].flatMap((id) => {
          const s = all.get(id)
          if (!s?.listing) return []
          const configRevision = revision(s)
          const taken = new Set<string>()
          return s.listing.tools.flatMap((tool) => {
            const wire = foreignToolName(id, tool.name, taken)
            taken.add(wire)
            if (s.off?.includes(tool.name)) return []
            const descriptor = Schema.decodeUnknownSync(McpSchema.Tool)(tool)
            return [
              {
                server: { id, name: s.name, ...(s.trusted && { trusted: s.trusted }) },
                tool,
                wire,
                configRevision,
                call: (input: unknown, lease: string) =>
                  Effect.suspend(() => {
                    const owner = story()
                    const current = store.get(id)
                    if (!owner || !current || revision(current) !== configRevision)
                      return Effect.fail(failure("unavailable", "External tool configuration changed"))
                    const secret = secretOf(s)
                    return use(s, (m) =>
                      m.callTool(
                        { tool: descriptor, arguments: input as Record<string, unknown> },
                        { timeout: "120 seconds" },
                      ),
                    ).pipe(
                      Effect.mapError((e) => failure(problem(e))),
                      Effect.flatMap((r) => content(r, lease, owner, secret)),
                    )
                  }),
              },
            ]
          })
        })
      })(),
  })
  return {
    list: store.list,
    refresh,
    forStory,
    close: Scope.close(scope, Exit.void),
    put: async (raw: string, payload: ExternalMcpPayload) => {
      if (!Schema.is(ExternalMcpId)(raw)) throw new InvalidRequest({ message: "Invalid external MCP id" })
      if (payload.secret && !data.secrets.get(payload.secret))
        throw new InvalidRequest({ message: "Unknown vault secret" })
      const old = store.get(raw)
      const next = { ...payload, id: raw }
      if (old && keyOf(old) !== keyOf(next)) versions.delete(keyOf(old))
      if (old && keyOf(old) === keyOf(next) && (old.listing !== undefined || old.problem !== undefined)) {
        store.put({
          ...next,
          ...(old.listing && { listing: old.listing }),
          ...(old.problem && { problem: old.problem }),
        })
        return store.get(raw)!
      }
      store.put(old?.listing && keyOf(old) === keyOf(next) ? { ...next, listing: old.listing } : next)
      return refresh(raw)
    },
    remove: (id: string) => {
      const endpoint = known(id)
      versions.delete(keyOf(endpoint))
      store.del(endpoint.id)
      return store.list()
    },
  }
}
export type ExternalMcpRegistry = ReturnType<typeof externalMcpRegistry>
