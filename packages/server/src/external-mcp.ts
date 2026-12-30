import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import { replaceKnownSecretsInJson } from "@effect-tavern/provider/src/redact.ts"
import {
  ExternalMcpId,
  ExternalMcpTool,
  foreignToolName,
  type ExternalMcpServer,
  type ExternalMcpPayload,
  type ExternalTools,
  type ExternalMcpProblemCode,
} from "@effect-tavern/runtime/src/external-mcp.ts"
import { asksForTools, endpointKey, type Endpoint } from "@effect-tavern/runtime/src/external-mcp-endpoint.ts"
import { DEFAULT_EXTERNAL_TOOL_EXEC_MS } from "@effect-tavern/runtime/src/agent-core/budget.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { MediaAsset } from "@effect-tavern/runtime/src/generated-media.ts"
import { MEDIA_FORMATS } from "@effect-tavern/runtime/src/media.ts"
import { hashBytes, hashUtf8, wellFormedText } from "@effect-tavern/runtime/src/storage.ts"
import { Context, Effect, Exit, Layer, RcMap, Schema, Scope } from "effect"
import { McpClient, McpProtocol, McpSchema, type McpClientError as Errors } from "effect/ai"
import { FetchHttpClient, HttpClient } from "effect/http"
import { version } from "./cli/config.ts"
import type { Data } from "./data.ts"
import { InvalidRequest } from "./errors.ts"
import type { LeasedMediaCas } from "./media-cas.ts"
import { bypass } from "./proxy-host.ts"

// @effect-diagnostics-next-line experimentalApiUsage:off
type McpClientError = Errors.McpClientError
// @effect-diagnostics-next-line experimentalApiUsage:off
type Session = McpClient.McpClient
const protocols = [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26]
const revision = (s: ExternalMcpServer) => hashUtf8(JSON.stringify([endpointKey(s), s.off, s.listing?.tools]))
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
const redact = (value: Schema.Json, secret: string | undefined): Schema.Json =>
  replaceKnownSecretsInJson(value, [secret])

export type MediaOwner = { readonly story: () => StoryId | undefined }
type Mount = { readonly serverId: ExternalMcpId; readonly tools: readonly string[] }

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
    const key = endpointKey(s)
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
    // No await between the compare and write. Preserve edits to name and disabled tools.
    const current = known(id)
    if (endpointKey(current) !== endpointKey(s)) return current
    const { problem: _problem, ...clean } = current
    const next =
      result._tag === "Success"
        ? { ...clean, listing: result.success }
        : { ...current, problem: { code: result.failure, at: Date.now() } }
    store.put(next)
    return next
  }
  // What each lease's calls have made so far, the nth under the handle `media:n`: all a model is told of it. A handle is
  // looked up in its own lease alone, so one copied from another run stands for nothing.
  const leases = new Map<string, MediaAsset[]>()
  const handleOf = (n: number) => `media:${n + 1}`
  const handled = (lease: string, asset: MediaAsset): string => {
    let made = leases.get(lease)
    if (!made) leases.set(lease, (made = []))
    const had = made.findIndex((m) => m.hash === asset.hash)
    return handleOf(had >= 0 ? had : made.push(asset) - 1)
  }
  const content = (
    result: McpSchema.CallToolResult,
    lease: string,
    story: StoryId | undefined,
    secret: string | undefined,
  ) =>
    Effect.gen(function* () {
      const text = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n")
      if (result.isError)
        return yield* Effect.fail(failure("tool_error", redact(text || "External tool failed", secret) as string))
      const made: MediaAsset[] = []
      const refs: Schema.Json[] = []
      yield* Effect.forEach(
        result.content,
        (c) =>
          Effect.gen(function* () {
            if (c.type !== "image" && c.type !== "audio") return
            const ext = Object.entries(MEDIA_FORMATS).find(([, v]) => v.kind === c.type && v.mime === c.mimeType)?.[0]
            if (!ext || story === undefined) {
              refs.push({ unsupported: c.type, bytes: c.data.byteLength })
              return
            }
            const hash = hashBytes(c.data)
            const asset: MediaAsset = { hash, ext, mime: c.mimeType, kind: c.type }
            yield* Effect.tryPromise({
              try: async () => {
                await media.acquire(hash)
                try {
                  await media.put(hash, c.data)
                  data.media.stage(lease, story, { hash, ext, mime: c.mimeType, bytes: c.data.byteLength })
                  if (made.some((m) => m.hash === hash)) return
                  made.push(asset)
                  refs.push({ mediaRef: handled(lease, asset), kind: asset.kind, mimeType: asset.mime })
                } catch (cause) {
                  // its story may have gone while the bytes were written: nothing points at them, so nothing would ever
                  // collect them
                  if (!data.media.holds(hash)) await media.discard(hash)
                  throw cause
                } finally {
                  media.release([hash])
                }
              },
              catch: () => failure("media_error", "Cannot store external media"),
            }).pipe(Effect.uninterruptible)
          }),
        { discard: true },
      )
      const value = redact((result.structuredContent ?? text) as Schema.Json, secret)
      return { value: refs.length ? { media: refs, ...(value !== "" && { value }) } : value, media: made }
    })
  // Descriptor decoding is shared across all stories and chats. Nothing opens a network connection until call().
  const descriptors = () =>
    new Map(
      store.list().map((s) => {
        const taken = new Set<string>()
        const configRevision = revision(s)
        const entries = (s.listing?.tools ?? []).flatMap((tool) => {
          const wire = foreignToolName(s.id, tool.name, taken)
          taken.add(wire)
          if (s.off?.includes(tool.name)) return []
          return [{ tool, wire, descriptor: Schema.decodeUnknownSync(McpSchema.Tool)(tool) }]
        })
        return [s.id, { s, configRevision, entries }] as const
      }),
    )
  let cache: { version: number; servers: ReturnType<typeof descriptors> } | undefined
  const servers = () => {
    const version = data.configVersion()
    if (!cache || cache.version !== version) cache = { version, servers: descriptors() }
    return cache.servers
  }
  const forRole = (grants: () => readonly Mount[], owner?: MediaOwner): ExternalTools => {
    const allowed = (id: ExternalMcpId, name: string) =>
      grants().some((m) => m.serverId === id && m.tools.includes(name))
    const select = (ids: readonly ExternalMcpId[], frozen?: readonly string[]) =>
      [...new Set(ids)].flatMap((id) => {
        const entry = servers().get(id)
        if (!entry) return []
        const { s, configRevision, entries } = entry
        return entries.flatMap(({ tool, wire, descriptor }) => {
          if (frozen ? !frozen.includes(wire) : !allowed(id, tool.name)) return []
          const available = () => allowed(id, tool.name) && servers().get(id)?.configRevision === configRevision
          return [
            {
              server: { id, name: s.name },
              tool,
              wire,
              configRevision,
              available,
              call: (input: unknown, lease: string, onUpdate?: (progress: { readonly label?: string }) => void) =>
                Effect.suspend(() => {
                  if (!available())
                    return Effect.fail(failure("unavailable", "External tool configuration or permission changed"))
                  const secret = secretOf(s)
                  onUpdate?.({ label: s.name })
                  return use<McpSchema.CallToolResult | undefined>(s, (m) =>
                    available()
                      ? m.callTool(
                          { tool: descriptor, arguments: input as Record<string, unknown> },
                          { timeout: DEFAULT_EXTERNAL_TOOL_EXEC_MS },
                        )
                      : Effect.succeed(undefined),
                  ).pipe(
                    Effect.mapError((e) => failure(problem(e))),
                    Effect.flatMap((r) =>
                      r ? content(r, lease, owner?.story(), secret) : Effect.fail(failure("unavailable")),
                    ),
                  )
                }),
            },
          ]
        })
      })
    return {
      resolve: (lease, mediaRef) => leases.get(lease)?.find((_, i) => handleOf(i) === mediaRef),
      release: (lease) => {
        if (leases.delete(lease)) data.media.finish(lease)
      },
      offer: () => select(grants().map((m) => m.serverId)),
      restore: select,
    }
  }
  return {
    list: store.list,
    refresh,
    forRole,
    close: Scope.close(scope, Exit.void),
    put: async (raw: string, payload: ExternalMcpPayload) => {
      if (!Schema.is(ExternalMcpId)(raw)) throw new InvalidRequest({ message: "Invalid external MCP id" })
      if (payload.secret && !data.secrets.get(payload.secret))
        throw new InvalidRequest({ message: "Unknown vault secret" })
      const old = store.get(raw)
      const next = { ...payload, id: raw }
      if (old && endpointKey(old) !== endpointKey(next)) versions.delete(endpointKey(old))
      // a grant trusts the server at its address; how it is reached or signed into changes nothing the player granted
      const moved = !!old && old.url !== next.url
      if (old && !asksForTools(old, next)) {
        store.put(
          { ...next, ...(old.listing && { listing: old.listing }), ...(old.problem && { problem: old.problem }) },
          moved,
        )
        return store.get(raw)!
      }
      store.put(next, moved)
      return refresh(raw)
    },
    remove: (id: string) => {
      const endpoint = known(id)
      versions.delete(endpointKey(endpoint))
      store.del(endpoint.id)
      return store.list()
    },
  }
}
export type ExternalMcpRegistry = ReturnType<typeof externalMcpRegistry>
