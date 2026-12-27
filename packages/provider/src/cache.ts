// Provider-layer prompt caching (#334, #348). The runtime marks where a prompt's cacheable parts end (`zoned`) and the
// call site says how its calls come (`CallCadenceRef`); `compileCache` turns the marks, the cadence, the connection's
// setting and a hat's wrap into what each vendor reads: Anthropic breakpoints and their TTL, Gemini's
// `cache_control: { mode: "off" }` (put in the body by `geminiFetch`, until @ai-sdk/google forwards it), nothing
// for a vendor that caches on its own. The marks never reach the wire.
import type { ModelMessage } from "ai"
import { Context, Effect } from "effect"
import { signedOnly } from "./messages.ts"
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

const MESSAGE_SOURCE = Symbol.for("tavern/messageSource")

/** Copy non-enumerable `SourceRef` provenance across shallow message clones (`zoned`, `compileCache`, `uncompileCache`). */
const preserveSource = <M extends ModelMessage>(from: ModelMessage, to: M): M => {
  const source = (from as unknown as Record<symbol, unknown>)[MESSAGE_SOURCE]
  if (source !== undefined)
    Object.defineProperty(to, MESSAGE_SOURCE, { value: source, enumerable: false, configurable: true })
  return to
}

type Mark = Exclude<PromptZone, "volatile">
/** `m` as the last message of a `zone` part: the prompt up to and with it is one cacheable piece. What follows the last
 *  mark is `volatile`. */
export const zoned = <M extends ModelMessage>(m: M, zone: Mark): M => preserveSource(m, { ...m, zone })
/** The zone `m` closes, when it is marked. */
export const zoneOf = (m: ModelMessage): Mark | undefined => (m as { zone?: Mark }).zone
/** Anthropic reads at most 4 breakpoints in a request, and refuses a fifth with a 400. */
const BREAKPOINTS = 4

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

/** Whether a message can carry a breakpoint on Anthropic's wire: it is sent (messages.ts `signedOnly`) and does not end
 *  in a thinking block, which takes no cache_control (@ai-sdk/anthropic drops one there into a warning nobody reads). */
const holds = (m: ModelMessage): boolean => {
  const sent = signedOnly(m)
  if (!sent) return false
  return typeof sent.content === "string" || sent.content.at(-1)?.type !== "reasoning"
}

/** Where each mark stands on Anthropic's wire: a message that cannot carry one (`holds`) hands its mark to the message
 *  before it that can, and past the vendor's budget the first mark (the head every call shares) and the last ones
 *  stay: the last two are what a loop's step reads and writes. */
const placed = (messages: readonly ModelMessage[]): (Mark | undefined)[] => {
  const zones = messages.map(zoneOf)
  let kept = -1
  messages.forEach((m, i) => {
    if (holds(m)) kept = i
    else if (zones[i] !== undefined) {
      if (kept >= 0) zones[kept] ??= zones[i]
      zones[i] = undefined
    }
  })
  const marked = zones.flatMap((z, i) => (z === undefined ? [] : [i]))
  for (const i of marked.slice(1, Math.max(1, marked.length - BREAKPOINTS + 1))) zones[i] = undefined
  return zones
}

/** The one place a prompt's cache meets a vendor: every provider call compiles its document here, and so does
 *  PromptCompiler's document for the design-time Prompt Tree. `static` takes the connection's TTL under `session`;
 *  every other breakpoint the short one; `burst` is always short; `oneshot` writes none. */
export const compileCache = (call: CacheCall, messages: readonly ModelMessage[]): CompiledCache => {
  const off = call.setting === "off" || call.wrapped === true || call.cadence === "oneshot"
  const breakpoints = new Map<number, CacheTtl>()
  const zones = off || call.format !== "anthropic" ? [] : placed(messages)
  const out = messages.map((m, i) => {
    const msg =
      zoneOf(m) === undefined
        ? m
        : preserveSource(m, (({ zone: _zone, ...rest }) => rest)(m as ModelMessage & { zone: Mark }))
    const zone = zones[i]
    if (zone === undefined) return msg
    const ttl: CacheTtl = zone === "static" && call.cadence === "session" && call.setting === "1h" ? "1h" : "5m"
    breakpoints.set(i, ttl)
    return preserveSource(m, {
      ...msg,
      providerOptions: {
        ...msg.providerOptions,
        anthropic: {
          ...msg.providerOptions?.anthropic,
          cacheControl: { type: "ephemeral", ...(ttl === "1h" && { ttl }) },
        },
      },
    })
  })
  return { messages: out, breakpoints, off }
}

/** Remove compiler-owned cache marks when a persisted provider request becomes the next run's input history. */
export const uncompileCache = (messages: readonly ModelMessage[]): ModelMessage[] =>
  messages.map((message) => {
    const anthropic = message.providerOptions?.anthropic
    if (!anthropic?.cacheControl) return message
    const { cacheControl: _cacheControl, ...provider } = anthropic
    const providerOptions = { ...message.providerOptions }
    if (Object.keys(provider).length) providerOptions.anthropic = provider
    else delete providerOptions.anthropic
    return preserveSource(message, {
      ...message,
      providerOptions: Object.keys(providerOptions).length ? providerOptions : undefined,
    })
  })

/** Mark the rolling prefix breakpoints for one multi-step request: the end of what the previous step sent (read back
 *  now) and, unless this is the final step, the end of what this step sends (read by the next step). Existing caller
 *  marks (`static` / `prefix`) stand intact. */
export const markLoopBreakpoints = (
  messages: readonly ModelMessage[],
  sentEnd: number,
  isLastStep: boolean,
): ModelMessage[] =>
  messages.map((m, i) =>
    i === sentEnd || (!isLastStep && i === messages.length - 1) ? zoned(m, zoneOf(m) ?? "prefix") : m,
  )

/** Persisted zone indices so a cold-resumed run restores the original static/prefix cache boundaries on `last.msgs`. */
export interface ZoneBounds {
  readonly staticEnd?: number
  readonly prefixEnd?: number
  readonly sentEnd?: number
}

export const extractZoneBounds = (messages: readonly ModelMessage[], sentEnd?: number): ZoneBounds | undefined => {
  let staticEnd: number | undefined
  let prefixEnd: number | undefined
  for (let i = 0; i < messages.length; i++) {
    const zone = zoneOf(messages[i])
    if (zone === "static") staticEnd = i
    else if (zone === "prefix") prefixEnd = i
  }
  const hasSent = sentEnd !== undefined && sentEnd >= 0
  if (staticEnd === undefined && prefixEnd === undefined && !hasSent) return undefined
  return {
    ...(staticEnd !== undefined && { staticEnd }),
    ...(prefixEnd !== undefined && { prefixEnd }),
    ...(hasSent && { sentEnd }),
  }
}

export const applyZoneBounds = (messages: readonly ModelMessage[], bounds?: ZoneBounds): ModelMessage[] => {
  if (!bounds) return [...messages]
  return messages.map((m, i) => {
    if (i === bounds.staticEnd) return zoned(m, "static")
    if (i === bounds.prefixEnd) return zoned(m, "prefix")
    return m
  })
}

/** A call's cache under the cadence it runs in: every provider call compiles its document through here, and hands what
 *  it compiled to its caller's `onSend` (call.ts `CallOptions`), which is what the harness shows of the call.
 *  `model`: the bound connection. */
export const cacheFor = (
  model: { readonly format?: Format; readonly cache?: CacheMode },
  messages: readonly ModelMessage[],
  o: SendOptions = {},
): Effect.Effect<CompiledCache> =>
  Effect.map(Effect.service(CallCadenceRef), (cadence) => {
    const sent = compileCache({ format: model.format, setting: model.cache, cadence, wrapped: o.wrapped }, messages)
    o.onSend?.(sent)
    return sent
  })
/** What a call says of its cache beside its document (call.ts `CallOptions` carries both). */
export interface SendOptions {
  /** A hat wraps the prompt into the delivery tool (#220): there is no stable prefix, so no cache is written. */
  readonly wrapped?: boolean | undefined
  /** Told each request a call sends, as compiled, before it leaves: a tool loop tells each step's. */
  readonly onSend?: ((sent: CompiledCache) => void) | undefined
}

/** Internal header carrying a call's `off` from `settings()` to the Gemini fetch wrapper (stripped before the request
 *  reaches the exchange observer or network). */
export const GEMINI_CACHE_OFF_HEADER = "x-tavern-cache-control"

type Content = { readonly role?: unknown; readonly parts?: unknown }
/** Neighbours of one role as one content: Gemini's turns alternate, and @ai-sdk/google writes each message as its own
 *  (a tool's result, then the player's word sent while it ran). */
const alternating = (contents: readonly Content[]): Content[] => {
  const out: Content[] = []
  for (const c of contents) {
    const last = out.at(-1)
    if (last && last.role === c.role && Array.isArray(last.parts) && Array.isArray(c.parts))
      out[out.length - 1] = { ...last, parts: [...last.parts, ...c.parts] }
    else out.push(c)
  }
  return out
}

/** What @ai-sdk/google leaves out of a Gemini body: `cache_control: { mode: "off" }` when the call writes no cache, and
 *  turns that alternate (`alternating`). Wraps outside `exchange.wrap` / `traced` so the Inspector sees the exact body
 *  sent upstream, and strips the internal signal header before it leaves. */
export const geminiFetch = <F extends (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
  inner: F,
): F =>
  ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const off = headers.get(GEMINI_CACHE_OFF_HEADER) === "off"
    headers.delete(GEMINI_CACHE_OFF_HEADER)
    let body = init?.body
    if (typeof body === "string") {
      try {
        const parsed = JSON.parse(body) as { readonly contents?: readonly Content[] } | null
        if (parsed && Array.isArray(parsed.contents))
          body = JSON.stringify({
            ...parsed,
            contents: alternating(parsed.contents),
            ...(off && !("cache_control" in parsed) && { cache_control: { mode: "off" } }),
          })
      } catch {
        /* non-JSON body: pass through untouched */
      }
    }
    return inner(input, { ...init, headers, ...(body !== undefined && { body }) })
  }) as F
