// A connection is one immutable record: wire format, endpoint prefix, credential, model, and what the endpoint can do.
// `compile` turns it into an ai-sdk model; nothing else in the harness knows which factory is behind it.
// Three formats only. Unset config fields are never sent.
import { createAnthropic } from "@ai-sdk/anthropic"
import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { LanguageModel } from "ai"
import type { CacheMode } from "./cache.ts"
import type { Effort, Model } from "./call.ts"
import { capabilities, type Capabilities } from "./capabilities.ts"
import { formatsOf, plan, type Endpoint, type Format } from "./url.ts"

import { observe, type OnExchange } from "./exchange.ts"
import { headerSecrets, redactOutboundBody } from "./redact.ts"
import { bodyFetch } from "./wire-body.ts"
import { onWire } from "./wire-schema.ts"

export { capabilities, DEFAULTS, type Capabilities } from "./capabilities.ts"
export type { Endpoint, Format } from "./url.ts"

/** Anthropic takes an API key (`x-api-key`) or an OAuth-style token (`Authorization: Bearer`); the others take either as bearer/key. */
export type Credential = { type: "api_key"; key: string } | { type: "auth_token"; token: string }

export interface Trace {
  url: string
  method: string
  status: number
  ms: number
  body?: string
}

export interface Connection {
  id: string
  format: Format
  endpoint: Endpoint
  credential: Credential
  model: string
  capabilities?: Partial<Capabilities>
  /** Cache policy: `"5m"` / `"1h"` lifetime (Anthropic breakpoint TTL), or `"off"` to disable cache writes (cache.ts). */
  cache?: CacheMode
  headers?: Record<string, string>
  /** Unset inherits the install default, "system" follows the host, false connects directly, a URL selects a proxy. */
  proxy?: string | false
  /** The model entry's call settings (providers.ts `ModelEntry`), carried through to `bind`. */
  effort?: Effort
  maxOutputTokens?: number
  chatSampling?: NonNullable<Model["chatSampling"]>
}

const secret = (c: Credential) => (c.type === "api_key" ? c.key : c.token)
// ai-sdk factories refuse an empty key even when the real credential rides in a header. Never sent as a real key.
const PLACEHOLDER = "managed-auth"

/** The header each format's factory puts the credential in. `listModels` uses the same table so the two cannot drift. */
export const authHeaders = (c: Connection): Record<string, string> => {
  const bearer = { authorization: `Bearer ${secret(c.credential)}` }
  switch (c.format) {
    case "anthropic":
      return {
        "anthropic-version": "2023-06-01",
        ...(c.credential.type === "api_key" ? { "x-api-key": c.credential.key } : bearer),
      }
    case "gemini":
      return c.credential.type === "api_key" ? { "x-goog-api-key": c.credential.key } : bearer
    case "openai-compatible":
      return bearer
  }
}

// the call signature, not `typeof fetch`: under Bun types that also carries `preconnect`, which a wrapper does not have
export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
type BunFetchRequestInit = RequestInit & { timeout?: false; proxy?: string | false }

/** The fetch this connection sends through: the runtime's, with `proxy` set on each request when the connection names
 *  one (`proxy` is not in the DOM RequestInit type, hence the cast). */
export const fetchFor =
  (c: Pick<Connection, "proxy">): Fetch =>
  (input, init) =>
    globalThis.fetch(input, {
      ...init,
      timeout: false,
      proxy: c.proxy === "system" ? undefined : c.proxy,
    } as BunFetchRequestInit)

/** Wraps fetch so the inspector can see what was actually sent: URL, status, latency, optionally the converted body.
 *  A fetch that throws (no route, a closed proxy, a timeout) is traced too, as status 0 with the time it took, and the
 *  error goes on up: the trace is how a probe tells "nothing answered" from "the answer was no". */
export const traced =
  (onTrace: (t: Trace) => void, withBody: boolean, inner: Fetch): Fetch =>
  async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const body = withBody && typeof init?.body === "string" ? init.body : undefined
    const t0 = performance.now()
    let status = 0
    try {
      const res = await inner(input, init)
      status = res.status
      return res
    } finally {
      onTrace({
        url,
        method: init?.method ?? "GET",
        status,
        ms: Math.round(performance.now() - t0),
        ...(body !== undefined && { body }),
      })
    }
  }

export interface CompileOptions {
  /** The conversation these requests belong to (`SESSION_HEADER`): one stable value for a story's calls. Unset, the
   *  bound model is a conversation of its own. */
  session?: string
  onExchange?: OnExchange
  onTrace?: (t: Trace) => void
  traceBody?: boolean
  fetch?: Fetch
  /** Live vault secrets redacted from outbound request bodies before leaving the tavern (headers stay untouched). */
  secrets?: () => readonly string[]
}

const combinedSecrets = (
  credential: string,
  headers?: Record<string, string>,
  extra?: () => readonly string[],
): (() => readonly string[]) => {
  const fixed = [credential, ...headerSecrets(headers)]
  return extra ? () => [...fixed, ...extra()] : () => fixed
}

/** The header a request names its conversation in. No vendor's own API reads it; gateways route and keep cache affinity
 *  by it, and some refuse a request without one. `x-session-id` is the name agent harnesses share. */
export const SESSION_HEADER = "x-session-id"

/** Set the provider's identity after the SDK has appended its runtime UA, including in a WebView, and name the
 *  conversation. The connection's own headers win on both. */
export const providerFetch = (c: Pick<Connection, "proxy" | "headers">, o: CompileOptions): Fetch => {
  const own = new Headers(c.headers)
  const userAgent = own.get("user-agent") ?? "effect-tavern"
  const session = own.get(SESSION_HEADER) ?? o.session ?? crypto.randomUUID()
  const inner = o.fetch ?? fetchFor(c)
  const send: Fetch = (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set("user-agent", userAgent)
    headers.set(SESSION_HEADER, session)
    return inner(input, { ...init, timeout: false, headers } as BunFetchRequestInit)
  }
  const tracedSend = o.onTrace ? traced(o.onTrace, o.traceBody ?? false, send) : send
  return (input, init) => {
    if (typeof init?.body !== "string") return tracedSend(input, init)
    const body = redactOutboundBody(init.body, o.secrets?.() ?? [])
    return tracedSend(input, body === init.body ? init : { ...init, body })
  }
}

const driver = (c: Connection, o: CompileOptions) => {
  const { base } = plan(c.format, c.endpoint, c.model)
  const fetch = bodyFetch(
    c.format,
    providerFetch(c, { ...o, secrets: combinedSecrets(secret(c.credential), c.headers, o.secrets) }),
  )
  const common = { baseURL: base, headers: c.headers, fetch }
  const cred = c.credential
  switch (c.format) {
    case "anthropic":
      return createAnthropic({
        ...common,
        ...(cred.type === "api_key" ? { apiKey: cred.key } : { authToken: cred.token }),
      })(c.model)
    case "openai-compatible":
      return createOpenAICompatible({
        ...common,
        name: "compat", // providerOptions for this model live under the key "compat"
        apiKey: secret(cred),
        supportsStructuredOutputs: capabilities(c).structured === "schema",
        includeUsage: true,
      })(c.model)
    case "gemini":
      return createGoogleGenerativeAI({
        ...common,
        ...(cred.type === "api_key"
          ? { apiKey: cred.key }
          : { apiKey: PLACEHOLDER, headers: { ...c.headers, ...authHeaders(c) } }),
      })(c.model)
  }
}

export const compile = (c: Connection, o: CompileOptions = {}): LanguageModel => onWire(c.format, driver(c, o))

/** A connection bound for calls: compiled once, with the settings a stage reads off it. What the connection leaves
 *  unset stays unset. */
export const bind = (c: Connection, o?: CompileOptions): Model => {
  const caps = capabilities(c)
  const exchange = o?.onExchange && observe(o.onExchange, c.model, secret(c.credential), c.headers, o.secrets, c.format)
  return {
    connection: c.id,
    format: c.format,
    model: compile(c, exchange ? { ...o, fetch: exchange.wrap(o?.fetch ?? fetchFor(c), { bodyRedacted: true }) } : o),
    ...(exchange && { exchange }),
    tools: caps.tools,
    prefill: caps.prefill,
    structured: caps.structured,
    reasoningBack: caps.reasoningBack,
    ...(c.effort !== undefined && { effort: c.effort }),
    ...(c.maxOutputTokens !== undefined && { maxOutputTokens: c.maxOutputTokens }),
    ...(c.chatSampling && { chatSampling: c.chatSampling }),
    ...(c.cache !== undefined && { cache: c.cache }),
  }
}

/** A listed model:its id, and the formats it is served under when the listing says (`supported_endpoints`, a
 *  gateway's field; absent on Anthropic, OpenAI and Gemini, where every model is on the one path). */
export interface Listed {
  id: string
  formats?: Format[]
}
const LISTING_MS = 60_000
/** GET {base}/models with the format's auth. Ids, each with its formats where the listing names them; a 404 means the
 *  endpoint does not list, not that it is down, and a 2xx that is not JSON (a reverse proxy's index page) fails as
 *  "not a listing". `onTrace` sees the one fetch, as on `compile`. */
export const listModels = async (c: Connection, o: CompileOptions = {}): Promise<Listed[]> => {
  const fetch = providerFetch(c, o)
  const res = await fetch(plan(c.format, c.endpoint).models, {
    headers: { ...c.headers, ...authHeaders(c) },
    signal: AbortSignal.timeout(LISTING_MS), // a list, no model's thought: nobody waits on it with a Stop
  })
  if (!res.ok) throw new Error(`model listing failed: HTTP ${res.status}`)
  let body: { data?: Array<{ id?: string; supported_endpoints?: unknown }>; models?: Array<{ name?: string }> }
  try {
    body = (await res.json()) as typeof body
  } catch {
    throw new Error("model listing failed: not JSON")
  }
  const rows: Listed[] =
    body.data?.map((m) => ({
      id: m.id as string,
      ...(Array.isArray(m.supported_endpoints) && {
        formats: formatsOf(m.supported_endpoints.filter((p): p is string => typeof p === "string")),
      }),
    })) ??
    body.models?.map((m) => ({ id: m.name?.replace(/^models\//, "") as string })) ??
    []
  return rows.filter((m) => typeof m.id === "string" && m.id !== "")
}
