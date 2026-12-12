// Provider-layer cache intent translation (#334): Anthropic breakpoints (`breakpoint` / `stripCacheControl`) and
// Gemini per-request `cache_control: { mode: "off" }` fetch injection (until @ai-sdk/google forwards it natively).
import type { ModelMessage } from "ai"

/** Cache breakpoint lifetime on a message: 5m for active traffic, 1h (2× write price) for slower human turns. */
export type CacheTtl = "5m" | "1h"
/** Connection-level cache policy: `"5m"` / `"1h"` lifetime, or `"off"` to disable cache writes on every call. */
export type CacheMode = CacheTtl | "off"

/** Internal header carrying per-call `cache: "off"` intent from `settings()` to the Gemini fetch wrapper (stripped
 *  before the request reaches the exchange observer or network). */
export const GEMINI_CACHE_OFF_HEADER = "x-tavern-cache-control"

export const breakpoint = <M extends ModelMessage>(m: M, ttl?: CacheTtl): M => ({
  ...m,
  providerOptions: {
    ...m.providerOptions,
    anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" ? { ttl } : {}) } },
  },
})

export const stripCacheControl = (m: ModelMessage): ModelMessage => {
  const anthropic = m.providerOptions?.anthropic
  if (!anthropic || !("cacheControl" in anthropic)) return m
  const { cacheControl: _cc, ...restAnthropic } = anthropic
  const { anthropic: _a, ...restProviders } = m.providerOptions!
  const providerOptions = Object.keys(restAnthropic).length
    ? { ...restProviders, anthropic: restAnthropic }
    : Object.keys(restProviders).length
      ? restProviders
      : undefined
  const { providerOptions: _p, ...restMsg } = m
  return providerOptions ? { ...restMsg, providerOptions } : restMsg
}

/** Injects `cache_control: { mode: "off" }` into Gemini JSON request bodies when the connection or call opted out of
 *  cache writes. Wraps outside `exchange.wrap` / `traced` so the Inspector sees the exact body sent upstream, and
 *  strips the internal signal header before it leaves. */
export const geminiCacheFetch = <F extends (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
  connectionOff: boolean,
  inner: F,
): F =>
  ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const callOff = headers.get(GEMINI_CACHE_OFF_HEADER) === "off"
    if (headers.has(GEMINI_CACHE_OFF_HEADER)) headers.delete(GEMINI_CACHE_OFF_HEADER)
    let body = init?.body
    if ((connectionOff || callOff) && typeof body === "string") {
      try {
        const parsed = JSON.parse(body) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("cache_control" in parsed)) {
          body = JSON.stringify({ ...parsed, cache_control: { mode: "off" } })
        }
      } catch {
        /* non-JSON body: pass through untouched */
      }
    }
    return inner(input, { ...init, headers, ...(body !== undefined && { body }) })
  }) as F
