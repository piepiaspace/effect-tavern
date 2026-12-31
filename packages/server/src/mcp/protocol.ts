// MCP's wire, as this server speaks it (#352, M4): JSON-RPC 2.0, the revisions it serves, the error codes, and the
// per-request metadata a modern request carries.
//
// Two eras. The modern one (2026-07-28) is stateless: every request names its revision and the client's capabilities
// in `_meta`, a server asks its client through a multi round-trip result (`input_required`), and change notifications
// flow on a `subscriptions/listen` stream. The legacy ones (2025-11-25, 2025-06-18, 2025-03-26) open with
// `initialize`: their state (revision, capabilities) lives in an HTTP session or the stdio process, and a server asks
// its client with a request of its own. Older clients (Claude Code and Codex among them for a while yet) are served
// the same tools and resources and the same guard; what they lack is change notifications.
import { Effect, Schema } from "effect"

export const MODERN = "2026-07-28"
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"] as const
export const SUPPORTED: readonly string[] = [MODERN, ...LEGACY]
export const isLegacy = (v: string): boolean => (LEGACY as readonly string[]).includes(v)

/** The reserved `_meta` keys. */
export const META = {
  version: "io.modelcontextprotocol/protocolVersion",
  capabilities: "io.modelcontextprotocol/clientCapabilities",
  client: "io.modelcontextprotocol/clientInfo",
  server: "io.modelcontextprotocol/serverInfo",
  subscription: "io.modelcontextprotocol/subscriptionId",
} as const

export const CODE = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  headerMismatch: -32020,
  missingCapability: -32021,
  unsupportedVersion: -32022,
} as const

export type Id = string | number
export type Params = Readonly<Record<string, unknown>>

/** A protocol error, with the HTTP status Streamable HTTP gives it (200 when the revision names none). */
export class McpError extends Schema.TaggedError<McpError>()("tavern/McpError", {
  code: Schema.Int,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
  status: Schema.optionalKey(Schema.Int),
}) {}

const unsupported = (requested: unknown) =>
  new McpError({
    code: CODE.unsupportedVersion,
    message: "Unsupported protocol version",
    data: { supported: SUPPORTED, requested },
    status: 400,
  })

/** One message read off the wire. */
export type Incoming =
  | { readonly kind: "request"; readonly id: Id; readonly method: string; readonly params: Params }
  | { readonly kind: "notification"; readonly method: string; readonly params: Params }
  | { readonly kind: "response"; readonly id: Id; readonly result?: unknown; readonly error?: unknown }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** A parsed body as a message, or why it is none. */
export const classify = (raw: unknown): Incoming | McpError => {
  if (!isObject(raw) || raw["jsonrpc"] !== "2.0")
    return new McpError({ code: CODE.invalidRequest, message: "not a JSON-RPC 2.0 message", status: 400 })
  const id = raw["id"]
  const validId = typeof id === "string" || (typeof id === "number" && Number.isInteger(id))
  if (typeof raw["method"] === "string") {
    const params = raw["params"] === undefined ? {} : raw["params"]
    if (!isObject(params))
      return new McpError({ code: CODE.invalidRequest, message: "params is not an object", status: 400 })
    if (id === undefined) return { kind: "notification", method: raw["method"], params }
    if (!validId)
      return new McpError({
        code: CODE.invalidRequest,
        message: "a request's id is a string or an integer",
        status: 400,
      })
    return { kind: "request", id: id, method: raw["method"], params }
  }
  if (validId && ("result" in raw || "error" in raw))
    return { kind: "response", id: id, result: raw["result"], error: raw["error"] }
  return new McpError({
    code: CODE.invalidRequest,
    message: "neither a request, a notification nor a response",
    status: 400,
  })
}

/** Who sent one request, as the server reads it: the revision, what it can be asked, and the name it gives itself
 *  (unverified: words for the player's eyes). */
export interface Caller {
  readonly version: string
  readonly modern: boolean
  /** It answers a form elicitation (the guard's question). */
  readonly elicits: boolean
  readonly client?: string
}

/** Whether capabilities declare form elicitation (an empty `elicitation` is form mode). */
const formElicitation = (capabilities: unknown): boolean => {
  const e = isObject(capabilities) ? capabilities["elicitation"] : undefined
  return isObject(e) && (Object.keys(e).length === 0 || "form" in e)
}

const clientName = (info: unknown): string | undefined =>
  isObject(info) && typeof info["name"] === "string" ? info["name"].slice(0, 120) : undefined

/** A modern request's caller from its `_meta`, or why it is malformed. */
export const modernCaller = (params: Params): Caller | McpError => {
  const meta = params["_meta"]
  const version = isObject(meta) ? meta[META.version] : undefined
  const capabilities = isObject(meta) ? meta[META.capabilities] : undefined
  if (typeof version !== "string" || !isObject(capabilities))
    return new McpError({
      code: CODE.invalidParams,
      message: `a request carries ${META.version} and ${META.capabilities} in its _meta`,
      status: 400,
    })
  if (version !== MODERN) return unsupported(version)
  const client = clientName((meta as Record<string, unknown>)[META.client])
  return { version, modern: true, elicits: formElicitation(capabilities), ...(client && { client }) }
}

/** Whether a request speaks the modern revision: it carries the per-request `_meta` version. */
export const speaksModern = (params: Params): boolean => {
  const meta = params["_meta"]
  return isObject(meta) && META.version in meta
}

/** A legacy caller from its `initialize`: the revision both speak (the client's, or the newest legacy one). */
export const legacyCaller = (params: Params): Caller => {
  const asked = params["protocolVersion"]
  const version = typeof asked === "string" && isLegacy(asked) ? asked : LEGACY[0]
  const client = clientName(params["clientInfo"])
  return { version, modern: false, elicits: formElicitation(params["capabilities"]), ...(client && { client }) }
}

const SERVER_INFO = { name: "effect-tavern", title: "Effect Tavern" } as const

/** A result as the caller's revision frames it: a modern one carries `resultType` and the server's name in `_meta`
 *  (an `input_required` one keeps its own); a legacy one knows neither, nor the caching hints. */
export const framed = (result: Params, caller: Pick<Caller, "modern">, version: string): Params => {
  if (caller.modern)
    return {
      resultType: "complete",
      ...result,
      _meta: { ...(result["_meta"] as object | undefined), [META.server]: { ...SERVER_INFO, version } },
    }
  const { resultType: _r, ttlMs: _t, cacheScope: _c, ...rest } = result
  return rest
}

export const responseOf = (id: Id, result: Params) => ({ jsonrpc: "2.0" as const, id, result })
export const errorOf = (id: Id | null, e: McpError) => ({
  jsonrpc: "2.0" as const,
  ...(id !== null && { id }),
  error: { code: e.code, message: e.message, ...(e.data !== undefined && { data: e.data }) },
})
export const notificationOf = (method: string, params: Params) => ({ jsonrpc: "2.0" as const, method, params })

/** A legacy caller's server-to-client elicitation bridge: tracks pending requests by id, dispatches incoming
 *  responses, and cleans up on interruption. */
export const createAsker = (nextId: () => string) => {
  const asking = new Map<string, (message: { readonly result?: unknown; readonly error?: unknown }) => void>()

  const ask =
    (send: (message: unknown) => void) =>
    (method: string, params: Params): Effect.Effect<unknown, McpError> =>
      Effect.callback<unknown, McpError>((resume) => {
        const id = nextId()
        asking.set(id, (m) => {
          resume(
            m.error === undefined
              ? Effect.succeed(m.result)
              : Effect.fail(new McpError({ code: CODE.internal, message: "the client could not answer" })),
          )
        })
        send({ jsonrpc: "2.0", id, method, params })
        return Effect.sync(() => void asking.delete(id))
      })

  const resolve = (message: { readonly id: Id; readonly result?: unknown; readonly error?: unknown }): boolean => {
    const key = String(message.id)
    const pending = asking.get(key)
    if (!pending) return false
    asking.delete(key)
    pending(message)
    return true
  }

  return { ask, resolve }
}
