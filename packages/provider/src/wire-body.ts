// What a vendor's API asks of a body that its @ai-sdk driver leaves as the prompt was: whose turn a conversation opens
// on, turns that alternate, a tool declared for every call told of. Done on the body itself, where it is known what the
// driver put in; outside `exchange.wrap` / `traced`, so the Inspector shows the bytes that leave.
import { GEMINI_CACHE_OFF_HEADER } from "./cache.ts"
import type { Format } from "./url.ts"

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
type Body = { readonly [key: string]: unknown }

/** The player's word before a conversation the model would open: a story's greeting, a hat's handshake. */
const OPENING = "Begin."

interface Content {
  readonly role?: unknown
  readonly parts?: unknown
}
/** Neighbours of one role as one content: Gemini's turns alternate, and @ai-sdk/google writes each message as its own
 *  (a tool's result, then the player's word sent while it ran). */
const alternating = (contents: readonly Content[]): readonly Content[] => {
  let merged = false
  const out: Content[] = []
  for (const c of contents) {
    const last = out.at(-1)
    if (last && last.role === c.role && Array.isArray(last.parts) && Array.isArray(c.parts)) {
      out[out.length - 1] = { ...last, parts: [...last.parts, ...c.parts] }
      merged = true
    } else out.push(c)
  }
  return merged ? out : contents
}
/** Gemini answers 400 to a function call that follows neither a user's turn nor a function's response. */
const openedByUser = (contents: readonly Content[]): readonly Content[] => {
  const first = contents[0]
  const calls = Array.isArray(first?.parts) && first.parts.some((p: { functionCall?: unknown }) => p?.functionCall)
  return first?.role === "model" && calls ? [{ role: "user", parts: [{ text: OPENING }] }, ...contents] : contents
}
const gemini = (body: Body, headers: Headers): Body => {
  const off = headers.get(GEMINI_CACHE_OFF_HEADER) === "off"
  headers.delete(GEMINI_CACHE_OFF_HEADER)
  const rawContents = body["contents"]
  if (!Array.isArray(rawContents)) return body
  const nextContents = openedByUser(alternating(rawContents))
  const addCacheOff = off && !("cache_control" in body)
  if (nextContents === rawContents && !addCacheOff) return body
  return {
    ...body,
    ...(nextContents !== rawContents && { contents: nextContents }),
    ...(addCacheOff && { cache_control: { mode: "off" } }),
  }
}

interface AnthropicMessage {
  readonly role?: unknown
  readonly content?: unknown
}
/** Claude's first message is the user's, and a request that holds a tool's call declares tools: one that offers none
 *  declares those its past called and lets none be called. */
const anthropic = (body: Body): Body => {
  const rawMessages = body["messages"]
  if (!Array.isArray(rawMessages)) return body
  const messages = rawMessages as readonly AnthropicMessage[]
  const needsOpening = messages[0]?.role === "assistant"
  const offers = Array.isArray(body["tools"]) && body["tools"].length > 0
  const called = offers
    ? []
    : messages.flatMap(({ content }) =>
        Array.isArray(content) ? content.flatMap((b) => (b?.type === "tool_use" ? [b.name as string] : [])) : [],
      )
  if (!needsOpening && called.length === 0) return body
  return {
    ...body,
    ...(needsOpening && { messages: [{ role: "user", content: OPENING }, ...messages] }),
    ...(called.length > 0 && {
      tools: [...new Set(called)].map((name) => ({ name, input_schema: { type: "object" } })),
      tool_choice: { type: "none" },
    }),
  }
}

const RULES: Partial<Record<Format, (body: Body, headers: Headers) => Body>> = { anthropic, gemini }

/** `inner`, sending each body as `format`'s API takes it. */
export const bodyFetch = (format: Format, inner: Fetch): Fetch => {
  const rule = RULES[format]
  if (!rule) return inner
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    let body = init?.body
    if (typeof body === "string") {
      try {
        const parsed: unknown = JSON.parse(body)
        if (parsed && typeof parsed === "object") {
          const next = rule(parsed as Body, headers)
          if (next !== parsed) body = JSON.stringify(next)
        }
      } catch {
        /* non-JSON body: pass through untouched */
      }
    }
    return inner(input, { ...init, headers, ...(body !== undefined && { body }) })
  }
}
