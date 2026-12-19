// Provider-layer prompt caching (#334, #348). The runtime marks where a prompt's cacheable parts end (`zoned`) and the
// call site says how its calls come (`CallCadenceRef`); `compileCache` turns the marks, the cadence, the connection's
// setting and a hat's wrap into what each vendor reads: Anthropic breakpoints and their TTL, Gemini's
// `cache_control: { mode: "off" }` (put in the body by `geminiCacheFetch`, until @ai-sdk/google forwards it), nothing
// for a vendor that caches on its own. The marks never reach the wire.
import type { ModelMessage } from "ai"
import { Context, Effect } from "effect"
import type { Format } from "./url.ts"

/** How long a part of a prompt stays the same: `static`, the head every call of a story shares (standing context, card
 *  fiction, a hat's head); `prefix`, the story so far, growing call by call; `volatile`, this call's own. */
export type PromptZone = "static" | "prefix" | "volatile"
/** How a call's prefix comes back: `oneshot`, not soon (no cache is written); `burst`, within minutes, as the steps of a
 *  tool loop (the short TTL); `session`, turn after turn at a player's pace (the connection's TTL). */
export const CALL_CADENCES = ["oneshot", "burst", "session"] as const
export type CallCadence = (typeof CALL_CADENCES)[number]
/** The cadence of the calls an effect makes. Unset, a call is `oneshot`: a capability called on its own pays for no
 *  cache write; a session provides `session` around its turns. */
export const CallCadenceRef = Context.Reference<CallCadence>("tavern/CallCadence", { defaultValue: () => "oneshot" })

/** Cache breakpoint lifetime: 5m for active traffic, 1h (2× write price) for slower human turns. */
export type CacheTtl = "5m" | "1h"
/** Connection-level cache policy: `"5m"` / `"1h"` lifetime, or `"off"` to disable cache writes on every call. */
export type CacheMode = CacheTtl | "off"

type Mark = Exclude<PromptZone, "volatile">
/** `m` as the last message of a `zone` part: the prompt up to and with it is one cacheable piece. What follows the last
 *  mark is `volatile`. */
export const zoned = <M extends ModelMessage>(m: M, zone: Mark): M => ({ ...m, zone })
/** The zone `m` closes, when it is marked. */
export const zoneOf = (m: ModelMessage): Mark | undefined => (m as { zone?: Mark }).zone

/** What a call's cache is compiled from: the vendor, the connection's setting, the cadence the call runs under, and
 *  whether a hat wraps the prompt into its delivery tool (#220: the tool, first in every vendor's cache order, changes
 *  each turn). No format: nothing is sent, so nothing is marked for a vendor. */
export interface CacheCall {
  readonly format?: Format | undefined
  readonly setting?: CacheMode | undefined
  readonly cadence: CallCadence
  readonly wrapped?: boolean | undefined
}
export interface CompiledCache {
  /** The messages as the SDK takes them: marks gone, an Anthropic breakpoint after each mark that is sent. */
  readonly messages: ModelMessage[]
  /** The breakpoints sent, by message index, each with its lifetime. */
  readonly breakpoints: ReadonlyMap<number, CacheTtl>
  /** No cache is written for this call: the connection's setting is `"off"` (it beats everything), the prompt is
   *  wrapped, or the call is `oneshot`. Anthropic gets no breakpoint, Gemini `cache_control: { mode: "off" }`. */
  readonly off: boolean
}

/** The one place a prompt's cache meets a vendor. `static` takes the connection's TTL under `session`; every other
 *  breakpoint the short one; `burst` is always short; `oneshot` writes none. */
export const compileCache = (call: CacheCall, messages: readonly ModelMessage[]): CompiledCache => {
  const off = call.setting === "off" || call.wrapped === true || call.cadence === "oneshot"
  const breakpoints = new Map<number, CacheTtl>()
  const out = messages.map((m, i) => {
    const zone = zoneOf(m)
    if (zone === undefined) return m
    const { zone: _zone, ...msg } = m as ModelMessage & { zone: Mark }
    if (off || call.format !== "anthropic") return msg
    const ttl: CacheTtl = zone === "static" && call.cadence === "session" && call.setting === "1h" ? "1h" : "5m"
    breakpoints.set(i, ttl)
    return {
      ...msg,
      providerOptions: {
        ...msg.providerOptions,
        anthropic: { cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) } },
      },
    }
  })
  return { messages: out, breakpoints, off }
}

/** A call's cache under the cadence it runs in: every provider call compiles through here, and so does what the harness
 *  shows of a call (the Inspector's messages, the Prompt Tree's breakpoints). `model`: the bound connection. */
export const cacheFor = (
  model: { readonly format?: Format; readonly cache?: CacheMode },
  messages: readonly ModelMessage[],
  wrapped?: boolean,
): Effect.Effect<CompiledCache> =>
  Effect.map(Effect.service(CallCadenceRef), (cadence) =>
    compileCache({ format: model.format, setting: model.cache, cadence, wrapped }, messages),
  )

/** Internal header carrying a call's `off` from `settings()` to the Gemini fetch wrapper (stripped before the request
 *  reaches the exchange observer or network). */
export const GEMINI_CACHE_OFF_HEADER = "x-tavern-cache-control"

/** Injects `cache_control: { mode: "off" }` into Gemini JSON request bodies when the call writes no cache. Wraps outside
 *  `exchange.wrap` / `traced` so the Inspector sees the exact body sent upstream, and strips the internal signal header
 *  before it leaves. */
export const geminiCacheFetch = <F extends (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
  inner: F,
): F =>
  ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const off = headers.get(GEMINI_CACHE_OFF_HEADER) === "off"
    if (headers.has(GEMINI_CACHE_OFF_HEADER)) headers.delete(GEMINI_CACHE_OFF_HEADER)
    let body = init?.body
    if (off && typeof body === "string") {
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
