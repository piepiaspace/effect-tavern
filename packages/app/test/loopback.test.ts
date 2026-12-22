// The page's side of the desktop loopback (web/loopback.ts) over a stand-in for Go's (loopback_bridge.go, whose own
// tests hold the listener, the door and the deadlock-free crossing): a request on the inbox runs through the handler
// it is given, marked as from outside, and its answer goes back head first and then as the handler's body streams;
// Go's cancel aborts the handler's request and stops its stream, and a stream that fails, or that Go refuses the rest
// of, cuts the answer short instead of closing it as whole. Requests run side by side between the synchronous
// library calls a server makes (web/sqlite.ts).
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { type LoopbackHead, type LoopbackMessage, type LoopbackRuntime, serveLoopback } from "../web/loopback.ts"
import { Database as PageDatabase } from "../web/sqlite.ts"

type Answer = {
  id: string
  method: "Host.AnswerLoopback" | "Host.AnswerLoopbackInline"
  head: LoopbackHead
  sent: string[]
  closed: boolean
  signal: AbortSignal
  /** Go refuses the rest: the source's send rejects from now, as when the client left */
  refuse(): void
  settled: Promise<unknown>
}

/** Go's side as the page meets it: the inbox it pushes messages on, and the answers the page calls with. */
const standInGo = () => {
  let push: ((m: LoopbackMessage) => void) | undefined
  let endInbox!: () => void
  let sourcesCreated = 0
  const answers: Answer[] = []
  const waiting: (() => void)[] = []
  const tick = () => waiting.splice(0).forEach((w) => w())
  const runtime: LoopbackRuntime = {
    channel: <T>(onmessage?: (v: T) => void) => {
      push = onmessage as (m: LoopbackMessage) => void
      return { close() {} }
    },
    call: (method, inbox) => {
      assert.equal(method, "Host.ServeLoopback")
      assert.ok(inbox)
      return new Promise<void>((resolve) => (endInbox = resolve))
    },
    source: <T>() => {
      sourcesCreated++
      let refused = false
      const s = {
        sent: [] as string[],
        closed: false,
        refuse: () => void (refused = true),
        send: async (v: T) => {
          if (refused || s.closed) throw new Error("mygo: source closed")
          s.sent.push(v as string)
          tick()
        },
        close: () => {
          s.closed = true
          tick()
        },
      }
      return s
    },
    callWith: (method, args, options) => {
      if (method === "Host.AnswerLoopbackInline") {
        const [id, head] = args as [string, LoopbackHead]
        const settled = Promise.resolve(undefined)
        answers.push({
          id,
          method,
          head,
          sent: [],
          closed: true,
          signal: options!.signal!,
          refuse: () => {},
          settled,
        })
        tick()
        return settled
      }
      assert.equal(method, "Host.AnswerLoopback")
      const [id, head, source] = args as [string, LoopbackHead, ReturnType<LoopbackRuntime["source"]> & Answer]
      let refuse!: () => void
      const settled = new Promise((resolve, reject) => {
        refuse = () => {
          source.refuse()
          reject(new Error("the request this answers is gone"))
        }
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason))
        const done = setInterval(() => source.closed && (clearInterval(done), resolve(undefined)), 1)
      })
      settled.catch(() => {})
      answers.push({
        id,
        method,
        head,
        get sent() {
          return source.sent
        },
        get closed() {
          return source.closed
        },
        signal: options!.signal!,
        refuse,
        settled,
      })
      tick()
      return settled
    },
  }
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise<void>((r) => (waiting.push(r), setTimeout(r, 5)))
    assert.ok(ok(), "the page never got there")
  }
  return {
    runtime,
    answers,
    get sourcesCreated() {
      return sourcesCreated
    },
    until,
    send: (m: LoopbackMessage) => push!(m),
    endInbox: () => endInbox(),
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const text = (a: Answer) => {
  if (a.method === "Host.AnswerLoopbackInline") {
    if (a.head.bodyText !== undefined) return a.head.bodyText
    if (a.head.body !== undefined) return dec.decode(Uint8Array.from(atob(a.head.body), (c) => c.charCodeAt(0)))
    return ""
  }
  return a.sent.map((s) => dec.decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))).join("")
}
const request = (id: string, body?: string, target = "/mcp"): LoopbackMessage => ({
  kind: "request",
  id,
  method: "POST",
  target,
  headers: [
    ["Accept", "application/json, text/event-stream"],
    ["Mcp-Method", "tools/call"],
    ["X-Tavern-Via", "forged"],
  ],
  ...(body !== undefined && { bodyText: body }),
})

/** A body the test writes as it pleases, and whether the page stopped reading it. */
const stream = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const s = {
    cancelled: false,
    body: new ReadableStream<Uint8Array>({
      start: (c) => void (controller = c),
      cancel: () => void (s.cancelled = true),
    }),
    write: (t: string) => controller.enqueue(enc.encode(t)),
    end: () => controller.close(),
    fail: () => controller.error(new Error("the stream broke")),
  }
  return s
}

test("a request runs through the handler, marked as from outside, and its answer streams back as it is written", async () => {
  const go = standInGo()
  const seen: Request[] = []
  const body = stream()
  const inbox = serveLoopback(
    go.runtime,
    async () => async (r) => {
      seen.push(r)
      return new Response(body.body, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
    "mygo://localhost/?recovered=1",
  )
  go.send(request("1", '{"jsonrpc":"2.0","id":1,"method":"tools/call"}', "/mcp?probe=1"))
  await go.until(() => go.answers.length === 1)
  const [r] = seen
  assert.deepEqual(
    [r.method, r.url, r.headers.get("x-tavern-via"), r.headers.get("mcp-method"), await r.text()],
    [
      "POST",
      "mygo://localhost/mcp?probe=1",
      "loopback",
      "tools/call",
      '{"jsonrpc":"2.0","id":1,"method":"tools/call"}',
    ],
  )
  const [a] = go.answers
  // the head goes before any of the body is written
  assert.deepEqual(
    [a.id, a.head.status, a.head.headers, a.sent],
    ["1", 200, [["content-type", "text/event-stream"]], []],
  )
  body.write("data: one\n\n")
  await go.until(() => a.sent.length === 1)
  assert.equal(a.closed, false)
  body.write("data: two\n\n")
  body.end()
  await go.until(() => a.closed)
  assert.equal(text(a), "data: one\n\ndata: two\n\n")
  await a.settled
  assert.equal(a.signal.aborted, false)
  // Go closes the inbox (where the app has no loopback, at once): the page is done with it
  go.endInbox()
  await inbox
  // a body-less answer (a notification's 202) closes at once
  const other = standInGo()
  void serveLoopback(other.runtime, async () => async () => new Response(null, { status: 202 }), "mygo://localhost/")
  other.send(request("2", "{}"))
  await other.until(() => other.answers[0]?.closed)
  assert.deepEqual([other.answers[0].head.status, other.answers[0].sent], [202, []])
})

test("Go's cancel aborts the handler's request, before its answer or while it streams, and never ends it as whole", async () => {
  const go = standInGo()
  const signals: AbortSignal[] = []
  const bodies = [stream(), stream()]
  void serveLoopback(
    go.runtime,
    async () => async (r) => {
      signals.push(r.signal)
      if (signals.length === 1)
        await new Promise((_, reject) => r.signal.addEventListener("abort", () => reject(r.signal.reason)))
      return new Response(bodies[signals.length - 1].body, { headers: { "content-type": "text/event-stream" } })
    },
    "mygo://localhost/",
  )
  go.send(request("1", "{}"))
  await go.until(() => signals.length === 1)
  go.send({ kind: "cancel", id: "1" })
  await go.until(() => signals[0].aborted)
  go.send(request("2", "{}"))
  await go.until(() => go.answers.length === 1)
  const [a] = go.answers
  assert.equal(a.id, "2") // the one cancelled before it answered was never answered
  bodies[1].write("data: one\n\n")
  await go.until(() => a.sent.length === 1)
  go.send({ kind: "cancel", id: "2" })
  await go.until(() => signals[1].aborted && bodies[1].cancelled && a.signal.aborted)
  assert.equal(a.closed, false)
  go.send({ kind: "cancel", id: "3" }) // one the page never had: nothing
})

test("a stream that fails, or that Go refuses the rest of, cuts the answer short and stops the handler", async () => {
  const go = standInGo()
  const signals: AbortSignal[] = []
  const bodies = [stream(), stream()]
  void serveLoopback(
    go.runtime,
    async () => async (r) => {
      signals.push(r.signal)
      return new Response(bodies[signals.length - 1].body)
    },
    "mygo://localhost/",
  )
  go.send(request("1", "{}"))
  await go.until(() => go.answers.length === 1)
  bodies[0].write("half")
  await go.until(() => go.answers[0].sent.length === 1)
  bodies[0].fail()
  await go.until(() => go.answers[0].signal.aborted)
  assert.equal(go.answers[0].closed, false)
  go.send(request("2", "{}"))
  await go.until(() => go.answers.length === 2)
  go.answers[1].refuse()
  bodies[1].write("nobody listens")
  await go.until(() => signals[1].aborted && bodies[1].cancelled)
  assert.equal(go.answers[1].closed, false)
})

test("a server that would not start, or a handler that throws, is answered in words", async () => {
  const go = standInGo()
  void serveLoopback(go.runtime, () => Promise.reject(new Error("file is not a database")), "mygo://localhost/")
  go.send(request("1"))
  await go.until(() => go.answers[0]?.closed)
  assert.equal(go.answers[0].head.status, 503)
  assert.match(text(go.answers[0]), /could not answer: file is not a database/)
})

test("requests run side by side, each between the synchronous library calls of the server, answered out of order", async () => {
  const go = standInGo()
  const db = new Database(":memory:")
  db.exec("create table seen(n integer)")
  // db.go over bun:sqlite, as page.test.ts has it: one synchronous request per statement
  const original = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
  class XMLHttpRequest {
    status = 0
    responseText = ""
    open(_m: string, path: string, async: boolean) {
      assert.deepEqual([path, async], ["/__db", false])
    }
    setRequestHeader() {}
    send(body: string) {
      const c = JSON.parse(body) as { sql: string; mode: string; params?: never[] }
      const q = db.query(c.sql)
      if (c.mode === "rows") this.responseText = JSON.stringify({ columns: q.columnNames, rows: q.values() })
      else this.responseText = JSON.stringify({ changes: q.run(...(c.params ?? [])).changes, lastInsertRowid: 0 })
      this.status = 200
    }
  }
  Object.assign(globalThis, { XMLHttpRequest })
  try {
    const library = new PageDatabase("tavern.db")
    const n = 6
    const gates = new Map<number, () => void>()
    void serveLoopback(
      go.runtime,
      async () => async (r) => {
        const i = Number(await r.text())
        library.query("insert into seen values (?)").run(i)
        await new Promise<void>((open) => gates.set(i, open))
        const [[count]] = library.query("select count(*) from seen").values() as [[number]]
        return new Response(`${i} after ${count}`)
      },
      "mygo://localhost/",
    )
    for (let i = 0; i < n; i++) go.send(request(String(i), String(i)))
    await go.until(() => gates.size === n) // every one in the handler at once, each past its first library call
    for (let i = n - 1; i >= 0; i--) {
      gates.get(i)!() // the last first
      await go.until(() => go.answers.length === n - i && go.answers.every((a) => a.closed))
    }
    assert.deepEqual(
      go.answers.map((a) => a.id),
      Array.from({ length: n }, (_, i) => String(n - 1 - i)),
    )
    for (const a of go.answers) assert.equal(text(a), `${a.id} after ${n}`)
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original })
  }
})

test("non-streaming buffered responses inline directly without creating a source, while binary falls back to base64", async () => {
  const go = standInGo()
  const received: Uint8Array[] = []
  const rawBinary = new Uint8Array([0xff, 0xfe, 0x00, 0x80])
  void serveLoopback(
    go.runtime,
    async () => async (r) => {
      const path = new URL(r.url).pathname
      received.push(new Uint8Array(await r.arrayBuffer()))
      if (path === "/json")
        return new Response(JSON.stringify({ ok: "你好" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      if (path === "/bin")
        return new Response(rawBinary, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        })
      if (path === "/bad-utf8")
        return new Response(rawBinary, {
          status: 200,
          headers: { "content-type": "text/plain" },
        })
      return new Response(null, { status: 202 })
    },
    "mygo://localhost/",
  )

  // 1. UTF-8 bodyText request -> inline bodyText JSON response (zero source created)
  go.send(request("j1", '{"msg":"世界"}', "/json"))
  await go.until(() => go.answers.length === 1)
  assert.equal(go.sourcesCreated, 0)
  assert.equal(go.answers[0].method, "Host.AnswerLoopbackInline")
  assert.equal(go.answers[0].head.inline, true)
  assert.equal(go.answers[0].head.bodyText, '{"ok":"你好"}')
  assert.equal(go.answers[0].head.body, undefined)
  assert.equal(dec.decode(received[0]), '{"msg":"世界"}')

  // 2. Binary base64 request fallback -> inline base64 binary response (zero source created)
  go.send({
    kind: "request",
    id: "b1",
    method: "POST",
    target: "/bin",
    body: btoa(String.fromCharCode(...rawBinary)),
  })
  await go.until(() => go.answers.length === 2)
  assert.equal(go.sourcesCreated, 0)
  assert.equal(go.answers[1].method, "Host.AnswerLoopbackInline")
  assert.equal(go.answers[1].head.bodyText, undefined)
  assert.deepEqual(
    Uint8Array.from(atob(go.answers[1].head.body!), (c) => c.charCodeAt(0)),
    rawBinary,
  )
  assert.deepEqual(received[1], rawBinary)

  // 3. Invalid UTF-8 under text/plain falls back cleanly to base64 body inline
  go.send(request("b2", "x", "/bad-utf8"))
  await go.until(() => go.answers.length === 3)
  assert.equal(go.sourcesCreated, 0)
  assert.equal(go.answers[2].method, "Host.AnswerLoopbackInline")
  assert.equal(go.answers[2].head.bodyText, undefined)
  assert.deepEqual(
    Uint8Array.from(atob(go.answers[2].head.body!), (c) => c.charCodeAt(0)),
    rawBinary,
  )

  // 4. Body-less 202 uses inline without creating a source
  go.send(request("n1", "{}", "/notify"))
  await go.until(() => go.answers.length === 4)
  assert.equal(go.sourcesCreated, 0)
  assert.equal(go.answers[3].method, "Host.AnswerLoopbackInline")
  assert.equal(go.answers[3].head.status, 202)
  assert.equal(go.answers[3].head.bodyText, undefined)
  assert.equal(go.answers[3].head.body, undefined)
})

test("non-SSE body probe failure on first or second read terminates the exchange with 502 instead of hanging", async () => {
  const go = standInGo()
  void serveLoopback(
    go.runtime,
    async () => async (r) => {
      const path = new URL(r.url).pathname
      if (path === "/fail-first") {
        const body = new ReadableStream<Uint8Array>({
          pull: () => Promise.reject(new Error("boom on first read")),
        })
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } })
      }
      if (path === "/fail-second") {
        let pulls = 0
        const body = new ReadableStream<Uint8Array>({
          pull: (c) => {
            if (pulls++ === 0) {
              c.enqueue(enc.encode('{"partial":'))
              return
            }
            return Promise.reject(new Error("boom on second read"))
          },
        })
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } })
      }
      return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })
    },
    "mygo://localhost/",
  )

  go.send(request("f1", "{}", "/fail-first"))
  await go.until(() => go.answers.length === 1)
  assert.equal(go.answers[0].id, "f1")
  assert.equal(go.answers[0].method, "Host.AnswerLoopbackInline")
  assert.equal(go.answers[0].head.status, 502)
  assert.match(text(go.answers[0]), /boom on first read/)

  go.send(request("f2", "{}", "/fail-second"))
  await go.until(() => go.answers.length === 2)
  assert.equal(go.answers[1].id, "f2")
  assert.equal(go.answers[1].method, "Host.AnswerLoopbackInline")
  assert.equal(go.answers[1].head.status, 502)
  assert.match(text(go.answers[1]), /boom on second read/)

  // Subsequent healthy requests continue normally
  go.send(request("ok1", "{}", "/ok"))
  await go.until(() => go.answers.length === 3)
  assert.equal(go.answers[2].head.status, 200)
  assert.equal(text(go.answers[2]), '{"ok":true}')
})
