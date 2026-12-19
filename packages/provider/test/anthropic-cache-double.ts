// An Anthropic Messages endpoint that caches as the vendor documents it (platform.claude.com, "Prompt caching",
// read 2026-12-18): at most 4 `cache_control` breakpoints (more is a 400), a 1h breakpoint never after a 5m one (a
// 400), a breakpoint below the model's minimum cacheable prefix writes nothing, a write stores the prefix up to its
// breakpoint, and a read looks back at most 20 positions from each breakpoint for a prefix an earlier request wrote
// (a run of consecutive tool_use, or of tool_result, blocks counting as one position). What a change misses follows the
// vendor's order `tools` → `system` → `messages`: a tool definition changed misses everything, a `tool_choice` changed
// only the messages. Tokens are counted as 4 chars.
// The usage it answers is what such a cache would bill: the proof a request READS what the one before it wrote.

/** The 1,024-token floor (Claude Opus 4.8, Sonnet 5): stricter than the 512 of the 5.5 generation. */
export const MIN_CACHEABLE = 1024
const tokens = (chars: number) => Math.ceil(chars / 4)

type Block = { type?: string; cache_control?: { type: string; ttl?: string }; [k: string]: unknown }
/** A request's blocks in the vendor's cache order: tools, system, then each message's content. */
export const blocksOf = (body: any): Block[] => {
  const text = (t: string, role?: string): Block => ({ type: "text", text: t, ...(role && { role }) })
  const messages = body.messages as { role: string; content: string | Block[] }[]
  return [
    ...((body.tools ?? []) as Block[]),
    ...(typeof body.system === "string" ? [text(body.system as string)] : ((body.system ?? []) as Block[])),
    ...messages.flatMap((m): Block[] =>
      typeof m.content === "string" ? [text(m.content, m.role)] : m.content.map((b) => ({ ...b, role: m.role })),
    ),
  ]
}
/** The positions of a request's breakpoints, by block index, with their TTL. */
export const breakpointsOf = (body: any): { at: number; ttl: string }[] =>
  blocksOf(body).flatMap((b, at) => (b.cache_control ? [{ at, ttl: b.cache_control.ttl ?? "5m" }] : []))

/** A reply as Anthropic streams it (`stream: true`): its text and tool_use blocks, one delta each, then its stop. */
const streamOf = (model: string, n: number, content: Block[], stop: string, usage: CacheUsage) => {
  const ev = (type: string, d: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`
  const cache = { cache_read_input_tokens: usage.cacheRead, cache_creation_input_tokens: usage.cacheWrite }
  const message = { id: `msg_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null }
  const events = [
    ev("message_start", { message: { ...message, usage: { input_tokens: usage.input, output_tokens: 0, ...cache } } }),
  ]
  content.forEach((b, index) => {
    const tool = b.type === "tool_use"
    events.push(
      ev("content_block_start", { index, content_block: tool ? { ...b, input: {} } : { type: "text", text: "" } }),
      ev("content_block_delta", {
        index,
        delta: tool
          ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) }
          : { type: "text_delta", text: b.text },
      }),
      ev("content_block_stop", { index }),
    )
  })
  events.push(
    ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }),
    ev("message_stop", {}),
  )
  return new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } })
}

export interface CacheUsage {
  input: number
  cacheRead: number
  cacheWrite: number
}

/** A cache shared by the requests one double answers. `answer` is the reply's content and stop reason. */
export const anthropicCacheDouble = (answer: (body: any, index: number) => { content: unknown[]; stop: string }) => {
  const written = new Set<string>()
  const bodies: any[] = []
  const usages: CacheUsage[] = []
  const fetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string)
    bodies.push(body)
    const blocks = blocksOf(body)
    const marks = breakpointsOf(body)
    const refuse = (message: string) =>
      new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    if (marks.length > 4)
      return refuse(`A maximum of 4 blocks with cache_control may be provided. Found ${marks.length}.`)
    if (marks.some((m, i) => m.ttl === "1h" && marks.slice(0, i).some((p) => p.ttl === "5m")))
      return refuse("a ttl='1h' cache_control block must not come after a ttl='5m' one")
    // the prefix up to each block, marks left out (a mark is not content), and its size
    const keys: string[] = []
    const sizes: number[] = []
    let text = body.model as string
    const firstMessage =
      blocks.length -
      (body.messages as { content: string | Block[] }[]).reduce(
        (n, m) => n + (typeof m.content === "string" ? 1 : m.content.length),
        0,
      )
    for (const [i, { cache_control: _cc, ...b }] of blocks.entries()) {
      if (i === firstMessage) text += JSON.stringify(body.tool_choice ?? null)
      text += JSON.stringify(b)
      keys.push(text)
      sizes.push(tokens(text.length))
    }
    // positions: a run of tool_use (or tool_result) blocks is one
    const position = blocks.map((b, i) =>
      i > 0 && (b.type === "tool_use" || b.type === "tool_result") && blocks[i - 1].type === b.type ? 0 : 1,
    )
    let read = 0
    for (const { at } of marks) {
      for (let i = at, seen = 0; i >= 0 && seen < 20; i--) {
        if (position[i]) seen++
        if (written.has(keys[i])) {
          read = Math.max(read, sizes[i])
          break
        }
      }
    }
    let write = 0
    for (const { at } of marks)
      if (sizes[at] >= MIN_CACHEABLE) {
        written.add(keys[at])
        write = Math.max(write, sizes[at] - read)
      }
    const total = sizes.at(-1) ?? 0
    const usage = { input: total - read - write, cacheRead: read, cacheWrite: write }
    usages.push(usage)
    const { content, stop } = answer(body, bodies.length - 1)
    if (body.stream) return streamOf(body.model as string, bodies.length, content as Block[], stop, usage)
    return new Response(
      JSON.stringify({
        id: `msg_${bodies.length}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage: {
          input_tokens: usage.input,
          output_tokens: 1,
          cache_read_input_tokens: read,
          cache_creation_input_tokens: write,
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }
  return { fetch, bodies, usages }
}
