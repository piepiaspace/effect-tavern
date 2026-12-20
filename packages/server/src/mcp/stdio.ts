// MCP over stdio (#352, M4): newline-delimited JSON-RPC on the process's stdin and stdout, the person who started the
// process its caller (`tavern mcp`, cli/mcp.ts). A legacy client's `initialize` sets what the process remembers of it;
// a modern one says who it is on every request. Requests run side by side; `notifications/cancelled` stops one (no
// answer follows) and ends a subscription. A legacy client that elicits is asked with a request of the server's own;
// a modern one never is (the spec forbids server requests on stdio): its question rides an `input_required` result.
import { Effect, Exit, Fiber, Stream } from "effect"
import {
  classify,
  CODE,
  errorOf,
  legacyCaller,
  McpError,
  META,
  modernCaller,
  notificationOf,
  responseOf,
  speaksModern,
  type Caller,
  type Id,
  type Params,
} from "./protocol.ts"
import type { Exchange, McpServer } from "./server.ts"

/** Serve one client on `input` until it ends, every line written through `write`. */
export const mcpStdio = (
  server: McpServer,
  input: ReadableStream<Uint8Array>,
  write: (line: string) => void,
): Promise<void> => {
  const principal = `stdio:${crypto.randomUUID()}`
  const send = (message: unknown) => write(`${JSON.stringify(message)}\n`)
  const running = new Map<string, Fiber.Fiber<void>>()
  const asking = new Map<string, (m: { result?: unknown; error?: unknown }) => void>()
  let legacy: Caller | undefined
  let asked = 0

  const request = (method: string, params: Params): Effect.Effect<unknown, McpError> =>
    Effect.callback<unknown, McpError>((resume) => {
      const id = `tavern-${++asked}`
      asking.set(id, (m) => {
        asking.delete(id)
        resume(
          m.error === undefined
            ? Effect.succeed(m.result)
            : Effect.fail(new McpError({ code: CODE.internal, message: "the client could not answer" })),
        )
      })
      send({ jsonrpc: "2.0", id, method, params })
      return Effect.sync(() => void asking.delete(id))
    })

  const start = (id: Id, effect: Effect.Effect<void>) => {
    const key = JSON.stringify(id)
    const fiber = Effect.runFork(effect)
    running.set(key, fiber)
    fiber.addObserver(() => running.delete(key))
  }

  const onRequest = (id: Id, method: string, params: Params) => {
    let caller: Caller | McpError
    if (method === "initialize" && !speaksModern(params)) caller = legacy = legacyCaller(params)
    else if (speaksModern(params) || !legacy) caller = modernCaller(params)
    else caller = legacy
    if (caller instanceof McpError) return send(errorOf(id, caller))
    const x: Exchange = { ...caller, principal, ...(!caller.modern && caller.elicits && { request }) }
    if (method === "subscriptions/listen" && caller.modern) {
      const { acknowledged, updates } = server.listen(params)
      const meta = { [META.subscription]: id }
      send(notificationOf("notifications/subscriptions/acknowledged", { _meta: meta, notifications: acknowledged }))
      return start(
        id,
        Stream.runForEach(updates, (uri) =>
          Effect.sync(() => send(notificationOf("notifications/resources/updated", { _meta: meta, uri }))),
        ),
      )
    }
    start(
      id,
      server.answer(String(id), method, params, x).pipe(
        Effect.match({
          onSuccess: (result) => send(responseOf(id, result)),
          onFailure: (e) => send(errorOf(id, e)),
        }),
      ),
    )
  }

  const onLine = (line: string) => {
    if (!line.trim()) return
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      return send(errorOf(null, new McpError({ code: CODE.parse, message: "Parse error" })))
    }
    const message = classify(raw)
    if (message instanceof McpError) return send(errorOf(null, message))
    if (message.kind === "response") return asking.get(String(message.id))?.(message)
    if (message.kind === "request") return onRequest(message.id, message.method, message.params)
    if (message.method === "notifications/cancelled") {
      const fiber = running.get(JSON.stringify(message.params["requestId"]))
      if (fiber) Effect.runFork(Fiber.interrupt(fiber))
    }
  }

  return (async () => {
    const reader = input.getReader()
    const decoder = new TextDecoder()
    let pending = ""
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        let at: number
        while ((at = pending.indexOf("\n")) >= 0) {
          onLine(pending.slice(0, at))
          pending = pending.slice(at + 1)
        }
      }
      onLine(pending)
    } finally {
      await Promise.all(
        [...running.values()].map((f) => Effect.runPromiseExit(Fiber.interrupt(f)).then(Exit.isSuccess)),
      )
    }
  })()
}
