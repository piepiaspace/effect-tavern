// MCP over Streamable HTTP (#352, M4): `POST /mcp`, one JSON-RPC message a request, behind the gate every route has
// (request-gate.ts: the Host a rebinding page could forge, the Origin of another site's page) and the caller's
// credential: the operator's token on a listening server, the app's own on its loopback (its Go door checked the
// token, the page marks what it carried, outside.ts). GET and DELETE are 405: there is no session stream to open or end.
//
// A modern request (2026-07-28) carries its revision and capabilities in `_meta` and mirrors its method, name and
// revision in headers, which must match the body. A legacy one (2025-11-25, 2025-06-18, 2025-03-26) opens with
// `initialize`; its session id is the caller itself, sealed (seal.ts): the server keeps nothing, a restart sends the
// client to initialize again. Answers are JSON, but three: a modern `subscriptions/listen` is its stream of
// notifications, and a legacy call that may be asked about is an SSE stream the server's `elicitation/create` rides
// on, whose answer the client posts back. Closing a response cancels its request (and its question with it).
import { Effect, Exit, Fiber, Stream } from "effect"
import {
  CODE,
  classify,
  errorOf,
  isLegacy,
  legacyCaller,
  McpError,
  META,
  MODERN,
  modernCaller,
  notificationOf,
  responseOf,
  speaksModern,
  SUPPORTED,
  type Caller,
  type Id,
  type Params,
} from "./protocol.ts"
import { seal, unseal } from "./seal.ts"
import type { Exchange, McpServer } from "./server.ts"

/** Who may call: the operator's token, or what the app's loopback carried. */
export type Admit = { readonly kind: "token"; readonly token: string } | { readonly kind: "loopback" }

export const MCP_PATH = "/mcp"
/** The same as the app's loopback door (loopback.go): one message is small, a card in a call's input is not. */
const BODY_LIMIT = 2 * 1024 * 1024
const SESSION_TTL = 7 * 24 * 3_600_000
const KEEPALIVE_MS = 15_000
const SESSION = "mcp-session-id"
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const fatalDecoder = new TextDecoder("utf-8", { fatal: true })

const json = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  })
const failed = (id: Id | null, e: McpError, headers?: Record<string, string>) =>
  json(e.status ?? 200, errorOf(id, e), headers)
const mismatch = (message: string) => new McpError({ code: CODE.headerMismatch, message, status: 400 })

/** Constant time over the token's length: a wrong guess learns nothing of how near it came. */
const same = (a: string, b: string) => {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i % x.length] ?? 0) ^ (y[i % y.length] ?? 0)
  return diff === 0
}

/** A header value as sent, or its base64 sentinel decoded. */
const headerValue = (raw: string | null): string | undefined => {
  if (raw === null) return undefined
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(raw)
  if (!m) return raw
  try {
    return fatalDecoder.decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)))
  } catch {
    return undefined
  }
}

/** A modern request's mirrored headers against its body (the spec's Server Validation). */
const checkHeaders = (request: Request, method: string, params: Params, caller: Caller): McpError | undefined => {
  const version = request.headers.get("mcp-protocol-version")
  if (version !== caller.version)
    return mismatch(
      `Header mismatch: MCP-Protocol-Version ${version ?? "(missing)"} is not the body's ${caller.version}`,
    )
  if (request.headers.get("mcp-method") !== method)
    return mismatch(`Header mismatch: Mcp-Method does not name the body's ${method}`)
  const named =
    method === "resources/read"
      ? params["uri"]
      : method === "tools/call" || method === "prompts/get"
        ? params["name"]
        : undefined
  if (typeof named === "string" && headerValue(request.headers.get("mcp-name")) !== named)
    return mismatch(`Header mismatch: Mcp-Name does not name the body's ${named}`)
  return undefined
}

/** The body, read up to the limit in a single decode pass without copying chunks into an intermediate buffer. */
const bodyOf = async (request: Request): Promise<string | undefined> => {
  if (Number(request.headers.get("content-length") ?? 0) > BODY_LIMIT) return undefined
  if (!request.body) return ""
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > BODY_LIMIT) {
      await reader.cancel()
      return undefined
    }
    if (value.byteLength) parts.push(value)
  }
  if (parts.length === 0) return ""
  if (parts.length === 1) return decoder.decode(parts[0])
  const streamDecoder = new TextDecoder()
  let out = ""
  for (const p of parts) out += streamDecoder.decode(p, { stream: true })
  return out + streamDecoder.decode()
}

const frame = (message: unknown) => encoder.encode(`data: ${JSON.stringify(message)}\n\n`)
const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
}

/** An SSE response whose frames `run` writes; closing it interrupts `run`. */
const sse = (
  signal: AbortSignal,
  run: (send: (message: unknown) => void) => Effect.Effect<void>,
  keepalive = false,
) => {
  let fiber: Fiber.Fiber<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let open = true
  const stop = () => {
    open = false
    signal.removeEventListener("abort", abort)
    if (timer) clearInterval(timer)
    if (fiber) Effect.runFork(Fiber.interrupt(fiber))
  }
  let abort: () => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        if (!open) return
        stop()
        controller.close()
      }
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
      const send = (message: unknown) => open && controller.enqueue(frame(message))
      if (keepalive)
        timer = setInterval(() => open && controller.enqueue(encoder.encode(": keep-alive\n\n")), KEEPALIVE_MS)
      fiber = Effect.runFork(run(send))
      fiber.addObserver(() => {
        signal.removeEventListener("abort", abort)
        if (timer) clearInterval(timer)
        if (!open) return
        open = false
        controller.close()
      })
    },
    cancel: stop,
  })
  return new Response(body, { status: 200, headers: SSE_HEADERS })
}

export const mcpHttp = (server: McpServer, admit: Admit, via: (request: Request) => boolean) => {
  /** A legacy caller's open question to its client, by the id the server gave its request. */
  const asking = new Map<string, (message: { result?: unknown; error?: unknown }) => void>()
  const principal = admit.kind === "token" ? "token" : "loopback"

  const admitted = (request: Request) => {
    if (admit.kind === "loopback") return via(request)
    const auth = request.headers.get("authorization") ?? ""
    return auth.startsWith("Bearer ") && same(auth.slice(7).trim(), admit.token)
  }

  /** A legacy caller's way to be asked: a request on the call's own stream, its answer posted back. */
  const asker =
    (send: (message: unknown) => void) =>
    (method: string, params: Params): Effect.Effect<unknown, McpError> =>
      Effect.callback<unknown, McpError>((resume) => {
        const id = `tavern-${crypto.randomUUID()}`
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

  const answered = (
    id: Id,
    effect: Effect.Effect<Params, McpError>,
    signal: AbortSignal,
    headers?: Record<string, string>,
  ) =>
    Effect.runPromiseExit(effect, { signal }).then((exit) => {
      if (Exit.isSuccess(exit)) return json(200, responseOf(id, exit.value), headers)
      const e = exit.cause.reasons.find((r) => r._tag === "Fail")?.error
      return failed(id, e ?? new McpError({ code: CODE.internal, message: "the call was stopped" }), headers)
    })

  return async (request: Request): Promise<Response> => {
    if (!admitted(request))
      return json(
        401,
        { error: "this door wants the tavern's MCP token" },
        { "www-authenticate": 'Bearer realm="tavern"' },
      )
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } })
    const text = await bodyOf(request)
    if (text === undefined)
      return failed(
        null,
        new McpError({ code: CODE.invalidRequest, message: "the message is over 2 MiB", status: 413 }),
      )
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return failed(null, new McpError({ code: CODE.parse, message: "Parse error", status: 400 }))
    }
    if (Array.isArray(raw))
      return failed(
        null,
        new McpError({ code: CODE.invalidRequest, message: "one message a request: no batches", status: 400 }),
      )
    const message = classify(raw)
    if (message instanceof McpError) return failed(null, message)
    if (message.kind === "response") {
      asking.get(String(message.id))?.(message)
      return new Response(null, { status: 202 })
    }
    if (message.kind === "notification") return new Response(null, { status: 202 })
    const { id, method, params } = message
    const accepts = (request.headers.get("accept") ?? "").includes("text/event-stream")

    // ── modern ──
    if (speaksModern(params) || request.headers.get("mcp-protocol-version") === MODERN) {
      const caller = modernCaller(params)
      if (caller instanceof McpError) return failed(id, caller)
      const wrong = checkHeaders(request, method, params, caller)
      if (wrong) return failed(id, wrong)
      const x: Exchange = { ...caller, principal }
      if (method === "subscriptions/listen") {
        if (!accepts)
          return failed(
            id,
            new McpError({
              code: CODE.invalidRequest,
              message: "a subscription is an SSE stream: accept text/event-stream",
              status: 406,
            }),
          )
        const { acknowledged, updates } = server.listen(params)
        const meta = { [META.subscription]: id }
        return sse(
          request.signal,
          (send) =>
            Effect.sync(() =>
              send(
                notificationOf("notifications/subscriptions/acknowledged", {
                  _meta: meta,
                  notifications: acknowledged,
                }),
              ),
            ).pipe(
              Effect.andThen(
                Stream.runForEach(updates, (uri) =>
                  Effect.sync(() => send(notificationOf("notifications/resources/updated", { _meta: meta, uri }))),
                ),
              ),
            ),
          true,
        )
      }
      return answered(id, server.answer(String(id), method, params, x), request.signal)
    }

    // ── legacy ──
    const version = request.headers.get("mcp-protocol-version")
    if (version !== null && !isLegacy(version))
      return failed(
        id,
        new McpError({
          code: CODE.invalidRequest,
          message: `unsupported MCP-Protocol-Version ${version}; this server speaks ${SUPPORTED.join(", ")}`,
          status: 400,
        }),
      )
    if (method === "initialize") {
      const caller = legacyCaller(params)
      const session = seal(
        { v: caller.version, e: caller.elicits, ...(caller.client && { c: caller.client }) },
        SESSION_TTL,
      )
      return answered(id, server.answer(String(id), method, params, { ...caller, principal }), request.signal, {
        [SESSION]: session,
      })
    }
    const header = request.headers.get(SESSION)
    if (header === null)
      return failed(
        id,
        new McpError({
          code: CODE.invalidRequest,
          message: "initialize first: this request carries no Mcp-Session-Id",
          status: 400,
        }),
      )
    const s = unseal(header)
    if (!s || typeof s["v"] !== "string")
      return failed(
        id,
        new McpError({ code: CODE.invalidRequest, message: "this session is over: initialize again", status: 404 }),
      )
    const caller: Caller = {
      version: s["v"],
      modern: false,
      elicits: s["e"] === true,
      ...(typeof s["c"] === "string" && { client: s["c"] }),
    }
    if (method !== "tools/call" || !caller.elicits || !accepts)
      return answered(id, server.answer(String(id), method, params, { ...caller, principal }), request.signal)
    return sse(request.signal, (send) =>
      server.answer(String(id), method, params, { ...caller, principal, request: asker(send) }).pipe(
        Effect.match({
          onSuccess: (result) => send(responseOf(id, result)),
          onFailure: (e) => send(errorOf(id, e)),
        }),
      ),
    )
  }
}
