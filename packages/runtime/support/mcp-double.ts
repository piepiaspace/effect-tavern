// An MCP server over Streamable HTTP for tests (#371): a real listener on this machine, speaking MCP 2026-07-28 (no
// handshake, `_meta` and the protocol headers checked on every request) or a handshake-based earlier revision with a
// session, answering in JSON or as an event stream, behind a static header. Every request is kept
// whole (headers and body), so a test can say what reached the server, and the tools can change between listings.
// `kill` drops the listener and every open connection, a server dying under a call.

/** One tool of the double: its listing, and what a call answers (a `CallToolResult`). */
export interface DoubleTool {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
  readonly annotations?: Record<string, unknown>
  readonly call?: (args: Record<string, unknown>, headers: Headers) => unknown
}
/** One request as the double saw it. */
export interface DoubleRequest {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body: string
}

const text = (t: string) => ({ content: [{ type: "text", text: t }] })

export const mcpDouble = (o: {
  tools: readonly DoubleTool[]
  /** "legacy": a 2025-11-25 server that wants `initialize` and a session. */
  era?: "modern" | "legacy"
  /** Answers as an event stream, a notification before the response. */
  stream?: boolean
  beforeList?: () => Promise<void>
  /** A header every request must carry with this value. */
  auth?: { readonly header: string; readonly value: string }
}) => {
  let tools = o.tools
  const requests: DoubleRequest[] = []
  const sessions = new Set<string>()
  const answer = (id: unknown, body: unknown, init?: ResponseInit) => {
    const message = JSON.stringify({ jsonrpc: "2.0", id, ...(body as object) })
    if (!o.stream) return Response.json(JSON.parse(message), init)
    const progress = JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })
    return new Response(`: hello\n\ndata: ${progress}\n\nevent: message\ndata: ${message}\n\n`, {
      ...init,
      headers: { ...(init?.headers as object), "content-type": "text/event-stream" },
    })
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req: Request): Promise<Response> => {
      const body = await req.text()
      requests.push({ method: req.method, headers: Object.fromEntries(req.headers), body })
      if (req.method !== "POST") return new Response(null, { status: 405 })
      if (o.auth && req.headers.get(o.auth.header) !== o.auth.value) return new Response(null, { status: 401 })
      const msg = JSON.parse(body) as { id?: unknown; method: string; params?: Record<string, unknown> }
      if (o.era === "legacy") {
        if (msg.method === "initialize") {
          const session = crypto.randomUUID()
          sessions.add(session)
          return answer(
            msg.id,
            {
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "legacy-double", version: "1" },
              },
            },
            { headers: { "mcp-session-id": session } },
          )
        }
        const session = req.headers.get("mcp-session-id")
        if (session && !sessions.has(session)) return new Response(null, { status: 404 })
        if (!session)
          return Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Bad Request: No valid session ID provided" } },
            { status: 400 },
          )
        if (msg.id === undefined) return new Response(null, { status: 202 })
      } else {
        const meta = (msg.params?.["_meta"] ?? {}) as Record<string, unknown>
        if (
          req.headers.get("mcp-protocol-version") !== "2026-07-28" ||
          meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
          req.headers.get("mcp-method") !== msg.method
        )
          return Response.json(
            { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32020, message: "header mismatch" } },
            { status: 400 },
          )
      }
      if (msg.method === "server/discover")
        return answer(msg.id, {
          result: {
            resultType: "complete",
            ttlMs: 60000,
            cacheScope: "public",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "double", version: "1" } },
          },
        })
      if (msg.method === "tools/list") await o.beforeList?.()
      if (msg.method === "tools/list")
        return answer(msg.id, {
          result: {
            tools: tools.map((t) => ({ inputSchema: { type: "object" }, ...t, call: undefined })),
            ...(o.era !== "legacy" && { resultType: "complete", ttlMs: 60000, cacheScope: "private" }),
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "double", version: "1" } },
          },
        })
      if (msg.method === "tools/call") {
        const name = msg.params?.["name"]
        const tool = tools.find((t) => t.name === name)
        if (!tool || (o.era !== "legacy" && req.headers.get("mcp-name") !== name))
          return answer(msg.id, { error: { code: -32602, message: `no tool ${String(name)}` } })
        const args = (msg.params?.["arguments"] ?? {}) as Record<string, unknown>
        const result = tool.call ? await tool.call(args, req.headers) : text(`${tool.name} ran`)
        return answer(msg.id, {
          result: o.era === "legacy" ? result : { resultType: "complete", ...(result as object) },
        })
      }
      return answer(msg.id, { error: { code: -32601, message: `no method ${msg.method}` } })
    },
  })
  return {
    url: `${server.url}mcp`,
    requests,
    /** The tools the next listing gives. */
    setTools: (next: readonly DoubleTool[]) => void (tools = next),
    /** Every request of `method` (JSON-RPC), in order. */
    of: (method: string) => requests.filter((r) => r.body.includes(`"method":"${method}"`)),
    /** Lose all legacy sessions, as after a restart. */
    expire: () => sessions.clear(),
    kill: () => server.stop(true),
    [Symbol.dispose]: () => void server.stop(true),
  }
}
export type McpDouble = ReturnType<typeof mcpDouble>
