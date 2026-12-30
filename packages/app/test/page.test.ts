import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The server as the app runs it: the page bundle (web/bundle.ts) executed with a browser's globals and nothing of
// Bun or Node beyond what web/host.ts itself supplies, its library behind the same /__db protocol as db.go (here on
// bun:sqlite in memory). A Bun or Node API reaching a path the page takes (card install and export, revisions, a
// story, its opening) fails here before it fails on a phone; so does the library's protocol, and its reopening. With
// it, what the page asks of the host (web/host.ts `tavernHost`: a save's outcome, the clipboard, the appearance, the
// window, a recovered load) and what the player is shown when the start fails (web/failure.ts).
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { Database as PageDatabase } from "../web/sqlite.ts"
import { storyCalls, traced } from "../../server/src/sqlite-calls.ts"
import { batch } from "../../server/src/sqlite-batch.ts"
import type { Call } from "../../runtime/src/session.ts"
import { runInNewContext } from "node:vm"
import { beforeAll, test } from "vite-plus/test"
import { bundleGuard, bundleServer, withServer } from "../web/bundle.ts"
import { verbatim } from "../../runtime/test/cards/index.ts"
import { packCardZip, zipSource } from "../../runtime/src/bundle.ts"
import { MEDIA_FORMATS } from "../../runtime/src/media.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../../runtime/support/sandbox.ts"
import { latest } from "../../server/src/sqlite-schema.ts"

let code: string
beforeAll(async () => {
  // Include a space in outdir so percent-encoded URL pathnames fail here rather than in a spaced checkout.
  const outdir = mkdtempSync(join(tmpdir(), "tavern app "))
  try {
    const built = await bundleServer({ outdir, version: "test" })
    assert.ok(built.success, built.logs.map((l) => l.message).join("\n"))
    const server = await Bun.file(join(outdir, "server.js")).text()
    assert.ok(server.includes('"./sandbox.js"'))
    // the manual's corpus stays out of the start: fetched beside it on the first docs.search
    assert.ok(server.includes('"./docs-corpus.js"'))
    // run as a script, import.meta as a module in the page has it (no `main`)
    code = (await Bun.file(join(outdir, "server.js")).text())
      .replace(
        /import\{preparePageSandbox as ([\w$]+)\}from"\.\/sandbox\.js";/,
        "const $1=async()=>({preparePure:globalThis.pageSandbox.preparePure,runCodeModeEffect:globalThis.pageSandbox.runCodeModeEffect});",
      )
      .replaceAll("import.meta", "({ url: location.href })")
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
})

const card = await Bun.file(new URL("../../runtime/test/cards/wuxia.yaml", import.meta.url)).text()
const cardBytes = new TextEncoder().encode(card)
const quickjsWasm = await Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))).arrayBuffer()
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

type OutboundCall = { body?: string; redirect?: string; url: string; method: string; headers: [string, string][] }
/** What the page asked of Go's bound Host (host.go), by method. */
type HostCall = [method: string, ...args: unknown[]]
/** `tavernHost` as the client's src/host.ts declares it, as far as this test calls it. */
type PageHost = {
  save(file: Blob, name: string): Promise<boolean>
  copy(text: string, options?: { concealed?: boolean }): Promise<void>
  appearance: { get(): Promise<string>; set(a: string): Promise<void> }
  locale: {
    get(): Promise<string>
    set(l: string): Promise<void>
    resolved(): string | undefined
    onResolved(listener: (tag: string) => void): () => void
  }
  updater: {
    state(): Promise<{ status: string; currentVersion: string; autoCheck: boolean; autoDownload: boolean }>
    onState(listener: (state: { status: string; version?: string }) => void): () => void
    onOpen(listener: () => void): () => void
    check(): Promise<{ status: string; version?: string }>
    download(): Promise<void>
    install(): Promise<void>
    setPrefs(prefs: {
      autoCheck?: boolean
      autoDownload?: boolean
    }): Promise<{ autoCheck: boolean; autoDownload: boolean }>
    openInstallPermissionSettings(): Promise<void>
  }
  active: { now(): boolean; on(listener: (active: boolean) => void): () => void }
  recovered: boolean
  insetsHandled?: boolean
  loopback?: {
    state(): Promise<unknown>
    setEnabled(on: boolean): Promise<unknown>
    setPort(port: number): Promise<unknown>
    renewToken(): Promise<unknown>
  }
}
/** An element of the stand-in document: what failure.ts builds its notice from. */
type Shown = { id: string; role?: string; text: string }

/** WebKit 17.5 / macOS 14.5 `Request`: rejects `ReadableStream` bodies and strips forbidden headers on construction. */
class WebKitRequest extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    if (init?.body instanceof ReadableStream)
      throw new TypeError("WebKit 17.5 does not accept a ReadableStream Request body")
    super(input, init)
    for (const h of ["cookie", "origin", "referer", "user-agent"]) this.headers.delete(h)
  }
}

/** The desktop loopback as the page meets it (loopback_bridge.go): the inbox each load opens, and the answers it gives. */
type Loopback = {
  inboxes: { push(m: unknown): void }[]
  answers: {
    id: string
    head: { status: number; inline?: boolean; bodyText?: string; body?: string }
    body?: { sent: string[]; closed: boolean }
  }[]
  /** settles as an answer's body is closed whole */
  answered: ReturnType<typeof Promise.withResolvers<void>>
}
/** MyGo's runtime in the page: its fetch plugin (`plugin:fetch.Fetch`) in-memory, streaming chunks through `Channel`
 *  as Go's `net/http` does; Go's bound `Host` methods, recorded; the window's active state with its event; and the
 *  loopback's inbox and answers. */
const makeMyGo = (
  outbound: OutboundCall[],
  asked: HostCall[],
  window: { active: boolean; told: Set<(a: boolean) => void> },
  loopback: Loopback,
) => ({
  get windowActive() {
    return window.active
  },
  get locale() {
    return "zh-CN"
  },
  on(event: string, listener: (payload: unknown) => void) {
    if (event === "mygo:window-active") {
      window.told.add(listener)
      return () => void window.told.delete(listener)
    }
    if (event === "tavern:update-state" || event === "tavern:open-update") {
      return () => {}
    }
    assert.equal(event, "mygo:locale")
    return () => {}
  },
  channel(onmessage?: (v: unknown) => void) {
    const items: unknown[] = []
    const waiters: Array<(r: IteratorResult<unknown>) => void> = []
    let closed = false
    return {
      push(v: unknown) {
        if (closed) return
        if (onmessage) return onmessage(v)
        const w = waiters.shift()
        if (w) w({ value: v, done: false })
        else items.push(v)
      },
      end() {
        closed = true
        while (waiters.length) waiters.shift()!({ value: undefined, done: true })
      },
      close() {
        this.end()
      },
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            items.length
              ? Promise.resolve({ value: items.shift(), done: false })
              : closed
                ? Promise.resolve({ value: undefined, done: true })
                : new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve)),
        }
      },
    }
  },
  source() {
    const body = { sent: [] as string[], closed: false }
    return Object.assign(body, {
      send: async (v: string) => void body.sent.push(v),
      close: () => {
        body.closed = true
        loopback.answered.resolve()
      },
    })
  },
  async callWith(
    method: string,
    [id, head, body]: [string, Loopback["answers"][0]["head"], Loopback["answers"][0]["body"]],
  ) {
    if (method === "Host.AnswerLoopbackInline") {
      loopback.answers.push({ id, head })
      loopback.answered.resolve()
      return
    }
    assert.equal(method, "Host.AnswerLoopback")
    loopback.answers.push({ id, head, body })
  },
  async call(method: string, req: OutboundCall, parts: { push(v: unknown): void; end(): void }, ...rest: unknown[]) {
    if (method === "Host.ServeLoopback") {
      loopback.inboxes.push(req as unknown as Loopback["inboxes"][0])
      return new Promise(() => {}) // open for as long as the page is
    }
    if (method.startsWith("Host.")) {
      asked.push([method, ...[req, parts, ...rest].filter((a) => a !== undefined)])
      if (method === "Host.Appearance") return "dark"
      if (method === "Host.SetAppearance" && (req as unknown) === "sepia")
        throw new Error('the appearance is system, light or dark, not "sepia"')
      if (method === "Host.Locale") return "zh-CN"
      if (method === "Host.SetLocale" && (req as unknown) === "fr")
        throw new Error('the locale is system, zh-CN or en, not "fr"')
      if (method === "Host.UpdateState")
        return {
          status: "idle",
          platform: "desktop",
          currentVersion: "0.15.1",
          supportsAutoDownload: true,
          autoCheck: true,
          autoDownload: false,
        }
      if (method === "Host.CheckForUpdates")
        return {
          status: "available",
          platform: "desktop",
          currentVersion: "0.15.1",
          version: "0.15.2",
          supportsAutoDownload: true,
          autoCheck: true,
          autoDownload: false,
        }
      if (method === "Host.SetUpdatePrefs")
        return {
          status: "idle",
          platform: "desktop",
          currentVersion: "0.15.1",
          supportsAutoDownload: true,
          autoCheck: false,
          autoDownload: true,
        }
      return undefined
    }
    assert.equal(method, "plugin:fetch.Fetch")
    outbound.push(req)
    if (req.url === "https://models.dev/models.json") {
      parts.push({ status: 304, statusText: "Not Modified", headers: [], url: req.url })
      parts.end()
      return
    }
    if (req.url === "http://127.0.0.1:8765/mcp") {
      const message = JSON.parse(atob(req.body!)) as { method: string; id: number }
      const result =
        message.method === "server/discover"
          ? { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
          : message.method === "tools/call"
            ? { content: [{ type: "image", mimeType: "image/png", data: "YWJj" }] }
            : { tools: [{ name: "illustrate", inputSchema: { type: "object" } }] }
      const response = JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          ...result,
          resultType: "complete",
          ttlMs: 60000,
          cacheScope: "private",
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "fixture", version: "1" } },
        },
      })
      parts.push({ status: 200, statusText: "OK", headers: [["content-type", "text/event-stream"]], url: req.url })
      for (const chunk of ["data: " + response.slice(0, 12), response.slice(12) + "\n\n"])
        parts.push({ chunk: toBase64(new TextEncoder().encode(chunk)) })
      parts.end()
      return
    }
    if (req.url === "https://relay.example/v1/chat/completions") {
      const done = atob(req.body!).includes("media:1")
      const delta = done
        ? { role: "assistant", content: "done" }
        : {
            role: "assistant",
            tool_calls: [
              { index: 0, id: "draw", type: "function", function: { name: "mcp__art__illustrate", arguments: "{}" } },
            ],
          }
      const chunk = (value: unknown, finish: string | null) =>
        "data: " +
        JSON.stringify({
          id: "reply",
          object: "chat.completion.chunk",
          created: 0,
          model: "demo",
          choices: [{ index: 0, delta: value, finish_reason: finish }],
        }) +
        "\n\n"
      parts.push({ status: 200, statusText: "OK", headers: [["content-type", "text/event-stream"]], url: req.url })
      parts.push({
        chunk: toBase64(
          new TextEncoder().encode(chunk(delta, null) + chunk({}, done ? "stop" : "tool_calls") + "data: [DONE]\n\n"),
        ),
      })
      parts.end()
      return
    }
    if (req.url === "https://cards.example/wuxia.yaml") {
      const mid = Math.floor(cardBytes.byteLength / 2)
      parts.push({ status: 200, statusText: "OK", headers: [["content-type", "application/yaml"]], url: req.url })
      parts.push({ chunk: toBase64(cardBytes.subarray(0, mid)) })
      parts.push({ chunk: toBase64(cardBytes.subarray(mid)) })
      parts.end()
      return
    }
    if (req.url === "https://relay.example/v1/models") {
      parts.push({ status: 200, statusText: "OK", headers: [["content-type", "application/json"]], url: req.url })
      parts.push({ chunk: toBase64(new TextEncoder().encode('{"data":[]}')) })
      parts.end()
      return
    }
    parts.push({ status: 404, statusText: "Not Found", headers: [], url: req.url })
    parts.end()
  },
})

/** Run the full page lifecycle over both Android (`https://mygo.localhost`) and desktop/iOS (`mygo://localhost`). */
const verifyOrigin = async (schemeOrigin: string, locationOrigin = new URL(`${schemeOrigin}/`).origin) => {
  /** db.go over bun:sqlite: one JSON call per synchronous request, integers as integers. */
  const db = new Database(":memory:")
  let bridgeRequests = 0
  /** Every statement the bridge ran, with its parameters: what a budget below says was or was not read. */
  const statements: { sql: string; params: unknown[] }[] = []
  let afterRead: (() => void) | undefined
  const answer = (body: string): [number, string] => {
    type Step = { sql: string; mode: string; required?: string; params?: never[] }
    const c = JSON.parse(body) as Step & { steps: Step[] }
    class RequiredRow extends Error {}
    const execute = (step: Step) => {
      statements.push({ sql: step.sql, params: step.params ?? [] })
      if (step.mode === "exec") {
        db.exec(step.sql)
        return { changes: 0, lastInsertRowid: 0 }
      }
      const q = db.query(step.sql)
      const params = step.params ?? []
      if (step.mode === "rows") {
        const rows = q.values(...params)
        if (step.required && !rows.length) throw new RequiredRow(step.required)
        return { columns: q.columnNames, rows }
      }
      const r = q.run(...params)
      return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) }
    }
    try {
      if ((c.mode === "batch" || (c.mode === "read-batch" && c.steps.length > 1)) && db.inTransaction)
        throw new Error("cannot start a transaction within a transaction")
      const result =
        c.mode === "batch"
          ? { results: db.transaction(() => c.steps.map(execute)).immediate() }
          : c.mode === "read-batch"
            ? {
                results:
                  c.steps.length <= 1 ? c.steps.map(execute) : db.transaction(() => c.steps.map(execute)).deferred(),
              }
            : execute(c)
      return [200, JSON.stringify(result)]
    } catch (e) {
      return [
        422,
        JSON.stringify({
          error: e instanceof Error ? e.message : String(e),
          code: e instanceof RequiredRow ? "required-row" : undefined,
        }),
      ]
    }
  }
  class XMLHttpRequest {
    status = 0
    responseText = ""
    private path = ""
    open(_method: string, path: string, async: boolean) {
      assert.equal(async, false)
      this.path = path
    }
    setRequestHeader() {}
    send(body: string) {
      assert.equal(this.path, "/__db")
      bridgeRequests++
      ;[this.status, this.responseText] = answer(body)
      const interleave = afterRead
      afterRead = undefined
      interleave?.()
    }
  }

  const outbound: OutboundCall[] = []
  const asked: HostCall[] = []
  const loopback: Loopback = { inboxes: [], answers: [], answered: Promise.withResolvers() }
  const window = { active: true, told: new Set<(a: boolean) => void>() }
  /** What Go's /__save answers the next export with (save.go), and what the page posted to it. */
  let saveAnswer: () => Response = () => Response.json({ saved: true })
  const posted: { name: string; body: unknown }[] = []
  /** Go's media pool (media.go) as the page meets it: objects by hash, and what each PUT carried. */
  const pool = new Map<string, Uint8Array<ArrayBuffer>>()
  const puts: unknown[] = []
  const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex")
  const goMedia = async (path: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET"
    if (path === "/__media/gc") {
      assert.equal(method, "POST")
      for (const h of (JSON.parse(init?.body as string) as { hashes: string[] }).hashes) pool.delete(h)
      return new Response(null, { status: 204 })
    }
    const [, hash, ext] = /^\/__media\/([0-9a-f]{64})(?:\.(\w+))?$/.exec(path) ?? []
    assert.ok(hash, path)
    if (method === "PUT") {
      puts.push(init?.body)
      const view = init?.body as ArrayBufferView
      assert.ok(ArrayBuffer.isView(view), "the page puts bytes, never a Blob")
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice()
      if (sha256(bytes) !== hash) return new Response("mismatch", { status: 400 })
      pool.set(hash, bytes)
      return new Response(null, { status: 204 })
    }
    const bytes = pool.get(hash)
    const type = ext ? MEDIA_FORMATS[ext as keyof typeof MEDIA_FORMATS]?.mime : "application/octet-stream"
    if (!bytes || !type) return new Response(null, { status: 404 })
    const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get("range") ?? "")
    if (!range) return new Response(method === "HEAD" ? null : bytes, { headers: { "content-type": type } })
    const start = Number(range[1])
    if (start >= bytes.byteLength)
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.byteLength}` } })
    const end = Math.min(range[2] ? Number(range[2]) : Infinity, bytes.byteLength - 1)
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { "content-type": type, "content-range": `bytes ${start}-${end}/${bytes.byteLength}` },
    })
  }
  /** A page load: a fresh realm over the same library, as a relaunch or a reload is. `search` is the address Go loads
   *  it at; `xhr` stands in for the library's protocol when the library is to fail. */
  const load = (o: { search?: string; xhr?: unknown; languages?: string[] } = {}) => {
    const shown: Shown[] = []
    const element = (): Shown & Record<string, unknown> => {
      const el = {
        id: "",
        text: "",
        style: { cssText: "" },
        setAttribute: (k: string, v: string) => {
          if (k === "role") el.role = v
        },
        set textContent(t: string) {
          el.text = t
        },
        append: (child: Shown) => void (el.text += (el.text ? "\n" : "") + child.text),
      } as Shown & Record<string, unknown>
      return el
    }
    const page = {
      location: { href: `${schemeOrigin}/${o.search ?? ""}`, origin: locationOrigin },
      navigator: { userAgent: "Mozilla/5.0 AppleWebKit/605.1.15", languages: o.languages },
      XMLHttpRequest: o.xhr ?? XMLHttpRequest,
      mygo: makeMyGo(outbound, asked, window, loopback),
      document: {
        getElementById: (id: string) => shown.find((s) => s.id === id) ?? null,
        createElement: element,
        body: { append: (el: Shown) => void shown.push(el) },
      },
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        if (raw.endsWith("/quickjs.wasm")) {
          return Promise.resolve(new Response(quickjsWasm, { headers: { "content-type": "application/wasm" } }))
        }
        if (raw.startsWith("data:text/plain,")) return Promise.resolve(new Response(raw.slice(16)))
        if (raw.startsWith("/__media/")) return goMedia(raw, init)
        if (raw.startsWith("/__save?name=")) {
          posted.push({ name: decodeURIComponent(raw.slice(13)), body: init?.body })
          return Promise.resolve(saveAnswer())
        }
        return Promise.reject(new Error(`the page's own fetch is not for /api or external http(s): ${raw}`))
      },
      console: { ...console, debug() {} },
      Request: WebKitRequest,
      ...Object.fromEntries(
        (
          [
            "TextEncoder",
            "TextDecoder",
            "TextDecoderStream",
            "TextEncoderStream",
            "URL",
            "URLSearchParams",
            "Response",
            "Headers",
            "Blob",
            "File",
            "FormData",
            "ReadableStream",
            "WritableStream",
            "TransformStream",
            "AbortController",
            "AbortSignal",
            "DOMException",
            "Event",
            "EventTarget",
            "structuredClone",
            "queueMicrotask",
            "setTimeout",
            "clearTimeout",
            "setInterval",
            "clearInterval",
            "performance",
            "crypto",
            "atob",
            "btoa",
            "Intl",
            "WebAssembly",
          ] as const
        ).map((k) => [k, globalThis[k]]),
      ),
    } as Record<string, unknown>
    page["globalThis"] = page
    page["pageSandbox"] = { preparePure: bunPreparePure, runCodeModeEffect: bunRunCodeModeEffect }
    // Delete Promise.withResolvers (WebKit < 17.4) and ReadableStream.prototype[Symbol.asyncIterator] (WebKit < 26.4)
    // inside the VM realm so regressions fail immediately here.
    void runInNewContext(
      `delete Promise.withResolvers;\ndelete ReadableStream.prototype[Symbol.asyncIterator];\n(async () => {${code}\n})()`,
      page,
    )
    const fetch = page["fetch"] as typeof globalThis.fetch
    return {
      host: page["tavernHost"] as PageHost,
      started: () => page["tavernStarted"] === true,
      shown,
      fetch,
      api: (path: string, init?: RequestInit) => fetch(`/api${path}`, init),
      fullApi: (path: string, init?: RequestInit) => fetch(`${schemeOrigin}/api${path}`, init),
    }
  }

  const json = { "content-type": "application/json" }

  const first = load()
  const { fetch: pageFetch, fullApi, host: tavernHost } = first
  let { api } = first
  assert.deepEqual([first.started(), first.shown], [true, []]) // the server is up, and the page says nothing of it
  const host = (await (await api("/host")).json()) as { version: string; page: boolean; scripted: boolean }
  assert.deepEqual([host.version, host.page, host.scripted], ["test", true, false])
  assert.equal((await fullApi("")).status, 404) // `/api` bare rewrites to `/` (POST-only)
  assert.equal((await api("/cards", { method: "POST", body: card })).status, 200) // Bun.YAML, SHA-256, relative /api
  assert.equal((await fullApi("/cards?replace=1", { method: "POST", body: card })).status, 200) // full origin /api
  const exported = await api("/cards/wuxia/export.yaml")
  assert.match(exported.headers.get("content-disposition") ?? "", new RegExp(encodeURIComponent("竹林.yaml")))
  assert.match(await exported.text(), /^id: wuxia$/m)
  assert.equal(tavernHost.insetsHandled, schemeOrigin === "https://mygo.localhost")
  const whole = (await (await api("/cards/wuxia/whole")).json()) as { rev: string }
  assert.match(whole.rev, /^[0-9a-f]{64}$/)
  // The page's SQLite bridge sees the same independent shelf and assembly writes as the server.
  const localPath = "/cards/wuxia/local"
  const putLocal = async (suffix: string, body: object) => {
    const response = await api(localPath + suffix, { method: "PUT", body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    return response.json()
  }
  await putLocal("", { persona: null, tags: ["收藏"] })
  let before = bridgeRequests
  const chosen = await putLocal("/names", { names: { place: "渡口" } })
  assert.equal(bridgeRequests - before, 1)
  assert.deepEqual([chosen.persona, chosen.tags, chosen.names], [null, ["收藏"], { place: "渡口" }])
  before = bridgeRequests
  const fork = await api("/packs/starter/fork", { method: "POST" })
  assert.equal(fork.status, 200)
  assert.equal(bridgeRequests - before, 2)
  const copy = await fork.json()
  // Another editor changes an unrelated field after the first read. Retry against the new body in two more crossings.
  const toggle = (owner: string, kind: string, id: string, enabled: boolean) =>
    api(owner + "/toggle", { method: "PUT", body: JSON.stringify({ kind, id, enabled }) })
  before = bridgeRequests
  afterRead = () => db.query("update pack set name='Other editor' where id=?").run(copy.id)
  assert.equal((await toggle("/packs/" + copy.id, "entries", "language", false)).status, 200)
  assert.equal(bridgeRequests - before, 4)
  assert.deepEqual(
    db.query("select name,json_extract(json,'$.entries[0].enabled') from pack where id=?").values(copy.id),
    [["Other editor", 0]],
  )
  // A deleted source cannot be resurrected by a stale toggle.
  const vanished = await (await api("/packs/starter/fork", { method: "POST", body: "{}" })).json()
  afterRead = () => db.query("delete from pack where id=?").run(vanished.id)
  assert.equal((await toggle("/packs/" + vanished.id, "entries", "language", false)).status, 400)
  assert.equal(db.query("select 1 from pack where id=?").get(vanished.id), null)
  // Names and tags already committed by a second editor survive scoped local writes.
  db.query("update local set json=json_set(json,'$.tags',json(?)) where card='wuxia'").run(JSON.stringify(["并发"]))
  await putLocal("/names", { names: { char: "并发" } })
  assert.deepEqual((await (await api(localPath)).json()).tags, ["并发"])
  await putLocal("/names", { names: {} })
  await putLocal("", { persona: null, tags: ["收藏"] })

  assert.equal((await api(`/packs/${copy.id}`, { method: "DELETE" })).status, 200)
  const shelf = await (await api(localPath)).json()
  assert.deepEqual([shelf.persona, shelf.tags, shelf.pack], [null, ["收藏"], undefined])
  await putLocal("", {})
  const target = await (await api("/packs/starter/fork", { method: "POST", body: "{}" })).json()
  const beforeMove = bridgeRequests
  const moved = await api("/pack-transfers", {
    method: "POST",
    body: JSON.stringify({
      action: "move",
      source: "starter",
      target: target.id,
      selection: { entries: ["language"] },
    }),
  })
  assert.equal(moved.status, 200)
  assert.equal(bridgeRequests - beforeMove, 2) // read the two bodies, then commit both changes in one batch
  const afterMove = (await (await api("/packs")).json()) as { id: string; entries?: { id: string }[] }[]
  assert.ok(!afterMove.find((p) => p.id === "starter")?.entries?.some((e) => e.id === "language"))
  assert.equal(afterMove.find((p) => p.id === target.id)?.entries?.length, target.entries.length + 1)
  // A second editor saves after the first editor fetched its standing.
  const path = "/checkpoints/persona/race"
  const putPersona = (name: string) =>
    api("/personas/race", { method: "PUT", body: JSON.stringify({ name, text: "" }) })
  assert.equal((await putPersona("first")).status, 200)
  assert.equal((await putPersona("draft")).status, 200)
  const status = async () => (await (await api(path)).json()).standing
  const revert = (s: { workingHash: string; anchorHash: string }) =>
    api(path, {
      method: "POST",
      body: JSON.stringify({
        action: "revert",
        expectedWorkingHash: s.workingHash,
        expectedAnchorHash: s.anchorHash,
      }),
    })
  const old = await status()
  assert.equal((await putPersona("newer")).status, 200)
  const stale = await revert(old)
  assert.equal(stale.status, 409)
  const refusal = await stale.json()
  assert.equal(refusal.code, "checkpoint-changed")
  assert.deepEqual(refusal.standing, await status())
  assert.equal(refusal.standing.anchorHash, old.anchorHash)
  assert.equal((await (await api("/personas")).json()).find((p: { id: string }) => p.id === "race").name, "newer")
  assert.equal((await (await revert(refusal.standing)).json()).standing.status, "clean")
  assert.equal((await (await api("/personas")).json()).find((p: { id: string }) => p.id === "race").name, "first")
  await api("/personas/race", { method: "DELETE" })
  // Batched bridge crossings (#318): workshop autosave, checkpoint reads/pins, and asset editors stay within <=2 /__db calls.
  const countBridge = async <T>(run: () => Promise<T>): Promise<[T, number]> => {
    const start = bridgeRequests
    const out = await run()
    return [out, bridgeRequests - start]
  }
  const [createdCard, createCalls] = await countBridge(async () => {
    const r = await api("/cards/new", { method: "POST", headers: json, body: JSON.stringify({ title: "未命名卡片" }) })
    assert.equal(r.status, 200)
    return (await r.json()) as { card: { id: string }; cards: { id: string }[] }
  })
  assert.equal(createCalls, 2)
  const newCardId = createdCard.card.id
  const [wholeNew, wholeCalls] = await countBridge(async () => {
    const r = await api(`/cards/${newCardId}/whole`)
    assert.equal(r.status, 200)
    return (await r.json()) as { card: Record<string, unknown>; rev: string }
  })
  assert.equal(wholeCalls, 1)
  const [savedNew, saveCalls] = await countBridge(async () => {
    const r = await api(`/cards/${newCardId}/whole`, {
      method: "PUT",
      headers: json,
      body: JSON.stringify({ card: { ...wholeNew.card, title: "改名后" }, rev: wholeNew.rev }),
    })
    assert.equal(r.status, 200)
    return (await r.json()) as { card: { title: string }; cards: { id: string }[]; rev: string }
  })
  assert.equal(saveCalls, 2)
  assert.equal(savedNew.card.title, "改名后")
  const [cardCp, cardCpCalls] = await countBridge(async () => {
    const r = await api(`/checkpoints/card/${newCardId}`)
    assert.equal(r.status, 200)
    return (await r.json()) as { standing: { status: string; workingHash: string; anchorHash: string }; rev: string }
  })
  assert.equal(cardCpCalls, 1)
  assert.equal(cardCp.standing.status, "drifted")
  const [pinnedCp, pinCalls] = await countBridge(async () => {
    const r = await api(`/checkpoints/card/${newCardId}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        action: "pin",
        expectedWorkingHash: cardCp.standing.workingHash,
        expectedAnchorHash: cardCp.standing.anchorHash,
        rev: cardCp.rev,
      }),
    })
    assert.equal(r.status, 200)
    return (await r.json()) as { standing: { status: string }; rev: string }
  })
  assert.equal(pinCalls, 2)
  assert.equal(pinnedCp.standing.status, "clean")
  assert.equal((await countBridge(() => api("/packs")))[1], 1)
  assert.equal(
    (
      await countBridge(() =>
        api("/packs/batch-pack", {
          method: "PUT",
          headers: json,
          body: JSON.stringify({ name: "批处理包", entries: [] }),
        }),
      )
    )[1],
    1,
  )
  assert.equal((await countBridge(() => api("/packs/batch-pack", { method: "DELETE" })))[1], 1)
  assert.equal((await countBridge(() => api("/personas")))[1], 1)
  assert.equal(
    (
      await countBridge(() =>
        api("/personas/batch-persona", {
          method: "PUT",
          headers: json,
          body: JSON.stringify({ name: "批处理人设", text: "正文" }),
        }),
      )
    )[1],
    1,
  )
  assert.equal((await countBridge(() => api("/personas/batch-persona", { method: "DELETE" })))[1], 1)
  assert.equal(
    (
      await countBridge(() =>
        api("/hats/batch-hat", {
          method: "PUT",
          headers: json,
          body: JSON.stringify({ name: "批处理帽子", text: "正文" }),
        }),
      )
    )[1],
    2,
  )
  await api("/hats/batch-hat", { method: "DELETE" })
  assert.equal((await countBridge(() => api("/locals")))[1], 1)
  assert.equal((await countBridge(() => api(`/cards/${newCardId}`, { method: "DELETE" })))[1], 2)
  // a card of awkward text through the page's `yaml` (not Bun.YAML): exported and installed over itself, it reads
  // back whole as the same card, as on the shelf (server test/shelf.test.ts)
  const sent = await api("/cards?replace=1", { method: "POST", headers: json, body: JSON.stringify(verbatim) })
  assert.equal(sent.status, 200)
  const exportedVerbatim = await (await api(`/cards/${verbatim.id}/export.yaml`)).text()
  assert.equal((await api("/cards?replace=1", { method: "POST", body: exportedVerbatim })).status, 200)
  assert.deepEqual(((await (await api(`/cards/${verbatim.id}/whole`)).json()) as { card: unknown }).card, verbatim)
  assert.equal((await api(`/cards/${verbatim.id}`, { method: "DELETE" })).status, 200)
  // half of a surrogate pair, escaped in a file: `yaml` reads it (Bun.YAML stops at it), and the gate refuses it in words
  const halved = await api("/cards", {
    method: "POST",
    body: JSON.stringify({ ...verbatim, id: "halved", fiction: [{ id: "f", text: "雨\ud800停了。" }] }),
  })
  assert.equal(halved.status, 400)
  assert.match(((await halved.json()) as { message: string }).message, /^error broken-text fiction\[0\]\.text: /m)

  // HTTPS card link import streams multi-chunk response through @mygo-plugins/fetch + remote.ts getReader() loop.
  const proxy = "socks5://proxy.example:1080"
  assert.equal(await (await api("/network/proxy")).json(), null)
  assert.equal((await api("/network/proxy", { method: "PUT", body: JSON.stringify(proxy) })).status, 200)
  assert.equal((await api("/network/proxy", { method: "PUT", body: JSON.stringify("ftp://bad") })).status, 400)
  const linked = await api("/cards/link", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ url: "https://cards.example/wuxia.yaml", replace: true }),
  })
  assert.equal(linked.status, 200)
  const cardRequest = outbound.find((c) => c.url === "https://cards.example/wuxia.yaml")!
  assert.equal(new Headers(cardRequest.headers).get("x-tavern-fetch-proxy"), proxy)
  assert.deepEqual(((await linked.json()) as { card: { origin: unknown } }).card.origin, {
    via: "link",
    url: "https://cards.example/wuxia.yaml",
  })

  // External http(s) calls bypass `new Request()` so player-configured forbidden headers survive intact; non-http(s)
  // schemes stay on the WebView's own fetch.
  const relayRes = await pageFetch("https://relay.example/v1/models", {
    headers: {
      Origin: "https://player.example",
      Referer: "https://player.example/chat",
      Cookie: "sid=secret",
      "User-Agent": "TavernPlayer/1.0",
    },
  })
  assert.equal(relayRes.status, 200)
  const relaySent = outbound.find((c) => c.url === "https://relay.example/v1/models")!
  assert.deepEqual(Object.fromEntries(relaySent.headers), {
    cookie: "sid=secret",
    origin: "https://player.example",
    referer: "https://player.example/chat",
    "user-agent": "TavernPlayer/1.0",
  })
  assert.equal(await (await pageFetch("data:text/plain,local")).text(), "local")

  const key = (await (
    await api("/secrets", {
      method: "POST",
      body: JSON.stringify({ name: "Relay", type: "api_key", value: "local-test" }),
    })
  ).json()) as { id: string }
  const endpoint = "http://127.0.0.1:8765/mcp"
  const mcp = await api("/external-mcp/art", {
    method: "PUT",
    headers: json,
    body: JSON.stringify({ url: endpoint, name: "Art", secret: key.id, header: "X-Api-Token" }),
  })
  const listing = await mcp.text()
  assert.match(listing, /illustrate/)
  assert.doesNotMatch(listing, /local-test/)
  const calls = outbound.filter((r) => r.url === endpoint)
  assert.equal(calls.length, 2)
  for (const req of calls) {
    assert.equal(req.redirect, "error")
    assert.equal(new Headers(req.headers).get("x-api-token"), "local-test")
    assert.equal(new Headers(req.headers).get("x-tavern-fetch-proxy"), "direct")
  }
  const provider = {
    secret: key.id,
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    models: [],
    endpoints: { "openai-compatible": { url: "https://relay.example/v1", exactPrefix: true } },
  }
  for (const [setting, expected] of [
    [undefined, proxy],
    [false, "direct"],
    ["system", null],
    ["http://other:8080", "http://other:8080"],
  ] as const) {
    const saved = await api("/providers/relay", {
      method: "PUT",
      body: JSON.stringify({ ...provider, proxy: setting }),
    })
    assert.equal(saved.status, 200, await saved.text())
    const listing = await api("/providers/relay/models")
    assert.equal(listing.status, 200, await listing.text())
    assert.equal(new Headers(outbound.at(-1)!.headers).get("x-tavern-fetch-proxy"), expected)
  }

  const ready = await api("/providers/relay", {
    method: "PUT",
    headers: json,
    body: JSON.stringify({ ...provider, models: [{ id: "demo" }] }),
  })
  assert.equal(ready.status, 200, await ready.text())
  const grant = await api("/agents/builtin:author", {
    method: "PUT",
    headers: json,
    body: JSON.stringify({ delta: { externalMcp: [{ serverId: "art", tools: ["illustrate"] }] } }),
  })
  assert.equal(grant.status, 200, await grant.text())
  const turn = await api("/chats", {
    method: "POST",
    headers: json,
    body: JSON.stringify({
      input: { text: "draw" },
      settings: { mode: "agent", model: { provider: "relay", model: "demo" } },
    }),
  })
  const frames = await turn.text()
  const drawn = sha256(new TextEncoder().encode("abc"))
  assert.ok(frames.includes(`"media":[{"hash":"${drawn}","ext":"png"`), frames.slice(-1000))
  assert.ok(!frames.includes("/__media/"), "an address is the page's to write")
  assert.equal(await (await pageFetch(`/__media/${drawn}.png`)).text(), "abc")
  const chatId = db.query("select id from story where kind='chat'").values()[0][0]
  await api("/chats/" + String(chatId), { method: "DELETE" })
  assert.equal(pool.size, 0)
  // #224: the catalog and the SDK's Anthropic POST must carry the same UA across the native bridge.
  for (const userAgent of [undefined, "TavernPlayer/1.0"]) {
    const saved = await api("/providers/relay", {
      method: "PUT",
      body: JSON.stringify({
        ...provider,
        defaultFormat: "anthropic",
        endpoints: { anthropic: { url: "https://relay.example" } },
        headers: userAgent && { "User-Agent": userAgent },
      }),
    })
    assert.equal(saved.status, 200, await saved.text())
    const start = outbound.length
    await api("/providers/relay/models")
    await api("/providers/relay/test", { method: "POST", body: JSON.stringify({ model: "claude-test" }) })
    const expected = userAgent ?? "effect-tavern"
    assert.deepEqual(
      outbound.slice(start).map((r) => [r.method, r.url, new Headers(r.headers).get("user-agent")]),
      [
        ["GET", "https://relay.example/v1/models", expected],
        ["POST", "https://relay.example/v1/messages", expected],
      ],
    )
  }

  const made = (await (
    await fullApi("/stories", { method: "POST", headers: json, body: JSON.stringify({ card: "wuxia" }) })
  ).json()) as { current: number }
  const told = await api("/", {
    method: "POST",
    headers: { ...json, "x-tavern-story": String(made.current) },
    body: JSON.stringify({ kind: "greet" }),
  })
  assert.match(await told.text(), /^event: change$/m)
  // the 1.0.0 baseline schema initialized cleanly over the bridge in one transaction, none nested in another
  assert.equal(db.query("pragma user_version").values()[0][0], latest)
  assert.ok(statements.some((s) => s.sql.includes("node_fts")))

  // The bridge budgets, on a story with a pack and a persona of its own.
  const story = { ...json, "x-tavern-story": String(made.current) }
  assert.equal(
    (await api("/personas/wanderer", { method: "PUT", body: JSON.stringify({ name: "游侠", text: "你是游侠。" }) }))
      .status,
    200,
  )
  const other = (await (
    await api("/stories", { method: "POST", headers: json, body: JSON.stringify({ card: "wuxia" }) })
  ).json()) as { current: number }
  await (
    await api("/", {
      method: "POST",
      headers: { ...json, "x-tavern-story": String(other.current) },
      body: JSON.stringify({ kind: "greet" }),
    })
  ).text()
  const nodeReads = () => statements.filter((s) => /select json from node/i.test(s.sql)).length
  // PATCH /stories/<id>: checked, written and the one row read back, off this story's own line, in one crossing and
  // with no transaction inside another
  for (const body of [
    { pack: "starter", persona: "wanderer", title: "渡", starred: false, follow: true },
    { pack: "starter" },
    { persona: "wanderer" },
    { title: "渡口" },
    { starred: true },
  ]) {
    statements.length = 0
    before = bridgeRequests
    const patched = await api(`/stories/${made.current}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify(body),
    })
    assert.equal(patched.status, 200, JSON.stringify(body))
    assert.equal(bridgeRequests - before, 1, JSON.stringify(body))
    const { story: row, ...rest } = (await patched.json()) as { story: { id: number; title: string | null } }
    assert.deepEqual([row.id, Object.keys(rest)], [made.current, []])
    const lines = statements.filter((s) => /with recursive line/i.test(s.sql))
    assert.deepEqual(lines, [], "materialized story summary needs no recursive line walk")
  }
  const patched = (await (await api("/stories")).json()) as {
    stories: { id: number; title: string | null; starred: boolean; pack: string | null; persona: string | null }[]
  }
  // GET /stories/search: single /__db crossing for both >=3-char FTS5 and 1-char scan paths
  for (const q of ["雨夜", "竹林深"]) {
    before = bridgeRequests
    const searched = await api(`/stories/search?q=${encodeURIComponent(q)}`)
    assert.equal(searched.status, 200, q)
    assert.equal(bridgeRequests - before, 1, `search(${q}) must cross /__db once`)
  }
  const mine = patched.stories.find((s) => s.id === made.current)!
  assert.deepEqual([mine.title, mine.starred, mine.pack, mine.persona], ["渡口", true, "starter", "wanderer"])
  // warm GET /card: the story, its card's local row and origin, the defaults and the candidates in one crossing
  assert.equal((await api("/card", { headers: story })).status, 200)
  before = bridgeRequests
  const view = (await (await api("/card", { headers: story })).json()) as { pack: string; persona: string }
  assert.equal(bridgeRequests - before, 1)
  assert.deepEqual([view.pack, view.persona], ["starter", "wanderer"])
  before = bridgeRequests
  assert.equal((await api("/cards/wuxia")).status, 200)
  assert.equal(bridgeRequests - before, 1)
  // a card toggle: read the card, write it; the shelf row comes back from what was written
  await (await api("/nodes", { headers: story })).json() // the story's session is resident
  before = bridgeRequests
  const toggled = await api("/cards/wuxia/toggle", {
    method: "PUT",
    headers: json,
    body: JSON.stringify({ kind: "entries", id: "li", enabled: false }),
  })
  assert.equal(toggled.status, 200)
  assert.equal(bridgeRequests - before, 2)
  const answered = (await toggled.json()) as { ok: true; card: { id: string; origin: { edited?: boolean } } }
  const shelfRow = ((await (await api("/cards")).json()) as { id: string }[]).find((c) => c.id === "wuxia")
  assert.deepEqual(answered, { ok: true, card: shelfRow })
  assert.equal(answered.card.origin.edited, true)
  statements.length = 0
  assert.equal((await api("/nodes", { headers: story })).status, 200)
  assert.equal(nodeReads(), 0, "the resident session answers the nodes")

  // Editing an ancestor's field on a 100-node story projects all descendants under one Assembly and one read:
  // /__db crossings must stay O(1) instead of scaling 4N + 8 (previously 408 crossings at N = 100).
  const deep = (await (
    await api("/stories", { method: "POST", headers: json, body: JSON.stringify({ card: "wuxia" }) })
  ).json()) as { current: number }
  const deepStory = { ...json, "x-tavern-story": String(deep.current) }
  await api(`/stories/${deep.current}`, {
    method: "PATCH",
    headers: json,
    body: JSON.stringify({ pack: "starter", persona: "wanderer" }),
  })
  const sampleRow = db.query("select json from node where story = ? order by id limit 1").get(other.current) as {
    json: string
  }
  const sampleNode = JSON.parse(sampleRow.json) as Record<string, unknown>
  db.query("insert into node(story,id,json) values(?,?,?)").run(
    deep.current,
    1,
    JSON.stringify({ ...sampleNode, id: 1, parent: null }),
  )
  for (let i = 2; i <= 100; i++) {
    const turn = {
      ...sampleNode,
      id: i,
      parent: i - 1,
      input: { kind: "say", text: `turn ${i}` },
      reply: [{ kind: "prose", text: `reply ${i}` }],
      proseStatus: "settled",
      pre: { patches: [], events: [] },
      record: { patches: [], events: [] },
      amendments: [],
      read: [],
      deliveries: [],
      stages: {},
    }
    db.query("insert into node(story,id,json) values(?,?,?)").run(deep.current, i, JSON.stringify(turn))
  }
  db.query("update story set head = 100, next = 101 where id = ?").run(deep.current)
  // open and warm the 100-node session
  assert.equal((await api("/nodes", { headers: deepStory })).status, 200)
  before = bridgeRequests
  const amended = await api("/", {
    method: "POST",
    headers: deepStory,
    body: JSON.stringify({
      kind: "setField",
      node: 1,
      patches: [{ op: "replace", path: "/hp", value: 77 }],
    }),
  })
  assert.equal(amended.status, 200)
  const amendedText = await amended.text()
  const deepCrossings = bridgeRequests - before
  assert.match(amendedText, /^event: change$/m)
  assert.ok(amendedText.includes('"id":100'), "all 99 descendants invalidated in the change event")
  assert.ok(deepCrossings <= 6, `100-node root setField crossed /__db ${deepCrossings} times (expected <= 6)`)
  assert.equal((await api(`/stories/${deep.current}`, { method: "DELETE" })).status, 200)

  assert.equal((await api(`/stories/${other.current}`, { method: "DELETE" })).status, 200)

  // every card's local row in one answer, as the client's cold start asks (wire.ts `fetchLocals`)
  assert.deepEqual(await (await api("/locals")).json(), { wuxia: { id: "local", name: "wuxia", card: "wuxia" } })

  // A card's own files (#265): the .zip's bytes go to Go's pool (media.go) as bytes, the library keeps pointers only,
  // the card's view names /__media URLs that load from Go, and the export reads the bytes back into a .zip.
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7])
  const ferry = {
    id: "ferry",
    title: "渡口",
    fiction: [],
    greetings: [],
    lore: [],
    guard: [],
    catalogs: [{ id: "faces", kind: "image", baseUrl: "faces", items: [{ id: "calm", variants: ["calm.png"] }] }],
  }
  before = bridgeRequests
  statements.length = 0
  const zipped = await api("/cards", {
    method: "POST",
    body: packCardZip({
      cardText: JSON.stringify(ferry),
      assets: [["faces/calm.png", png]],
    }) as Uint8Array<ArrayBuffer>,
  })
  assert.equal(zipped.status, 200, await zipped.clone().text())
  assert.deepEqual([...pool.keys()], [sha256(png)])
  assert.ok(puts.every((b) => ArrayBuffer.isView(b)))
  const crossed = JSON.stringify(statements)
  assert.ok(!crossed.includes(toBase64(png)) && !crossed.includes(png.join(",")), "no media byte crosses /__db")
  const ferried = (await (
    await api("/stories", { method: "POST", headers: json, body: JSON.stringify({ card: "ferry" }) })
  ).json()) as { current: number }
  const ferryView = (await (
    await api("/card", { headers: { ...json, "x-tavern-story": String(ferried.current) } })
  ).json()) as { assets?: Record<string, string> }
  const url = ferryView.assets?.["faces/calm.png"]
  assert.equal(url, `/__media/${sha256(png)}.png`)
  const loaded = await pageFetch(url)
  assert.equal(loaded.headers.get("content-type"), "image/png")
  assert.deepEqual(new Uint8Array(await loaded.arrayBuffer()), png)
  const zipOut = await api("/cards/ferry/export")
  assert.equal(zipOut.headers.get("content-type"), "application/zip")
  assert.deepEqual(await zipSource(new Uint8Array(await zipOut.arrayBuffer())).readAsset("faces/calm.png"), png)
  assert.equal((await api(`/stories/${ferried.current}`, { method: "DELETE" })).status, 200)
  assert.equal((await api("/cards/ferry", { method: "DELETE" })).status, 200)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(pool.size, 0, "the card's files leave Go's pool with it")

  // tavernHost.save: bytes to Go (a Blob gets no body through WebKit's custom scheme), and the outcome from the body
  // of an answer that began before the picker opened: saved, cancelled, or why not. A failure before the picker has
  // its own status; an answer cut short is said in plain words, not as a parse error.
  const file = new Blob(["id: wuxia\n"])
  assert.equal(await tavernHost.save(file, "古风/武侠.yaml"), true)
  assert.equal(posted[0].name, "古风/武侠.yaml")
  assert.ok(posted[0].body instanceof ArrayBuffer && new TextDecoder().decode(posted[0].body) === "id: wuxia\n")
  saveAnswer = () => Response.json({ saved: false })
  assert.equal(await tavernHost.save(file, "a.yaml"), false)
  saveAnswer = () => Response.json({ saved: false, error: "The file could not be saved: disk full" })
  await assert.rejects(tavernHost.save(file, "a.yaml"), /^Error: The file could not be saved: disk full$/)
  saveAnswer = () => new Response("The export arrived empty, so nothing was saved.\n", { status: 400 })
  await assert.rejects(tavernHost.save(file, "a.yaml"), /^Error: The export arrived empty, so nothing was saved\.$/)
  saveAnswer = () => new Response('{"sav')
  await assert.rejects(tavernHost.save(file, "a.yaml"), /The save ended before the app answered/)

  // the clipboard and the appearance are Go's bound methods, by name; a refusal there rejects here
  await tavernHost.copy("sk-live", { concealed: true })
  await tavernHost.copy("plain")
  assert.equal(await tavernHost.appearance.get(), "dark")
  await tavernHost.appearance.set("light")
  await assert.rejects(tavernHost.appearance.set("sepia"), /system, light or dark/)
  assert.equal(await tavernHost.locale.get(), "zh-CN")
  assert.equal(tavernHost.locale.resolved(), "zh-CN")
  await tavernHost.locale.set("system")
  await assert.rejects(tavernHost.locale.set("fr"), /system, zh-CN or en/)
  assert.equal((await tavernHost.updater.state()).status, "idle")
  assert.equal((await tavernHost.updater.check()).version, "0.15.2")
  await tavernHost.updater.download()
  await tavernHost.updater.install()
  assert.equal((await tavernHost.updater.setPrefs({ autoCheck: false, autoDownload: true })).autoDownload, true)
  await tavernHost.updater.openInstallPermissionSettings()
  const offUpdateState = tavernHost.updater.onState(() => {})
  const offUpdateOpen = tavernHost.updater.onOpen(() => {})
  offUpdateState()
  offUpdateOpen()
  assert.deepEqual(asked.splice(0), [
    ["Host.Copy", "sk-live", true],
    ["Host.Copy", "plain", false],
    ["Host.Appearance"],
    ["Host.SetAppearance", "light"],
    ["Host.SetAppearance", "sepia"],
    ["Host.Locale"],
    ["Host.SetLocale", "system"],
    ["Host.SetLocale", "fr"],
    ["Host.UpdateState"],
    ["Host.CheckForUpdates"],
    ["Host.DownloadUpdate"],
    ["Host.InstallUpdate"],
    ["Host.SetUpdatePrefs", { autoCheck: false, autoDownload: true }],
    ["Host.OpenInstallPermissionSettings"],
  ])

  // the window: active as MyGo tells it, each change heard until the listener is taken off
  const heard: boolean[] = []
  const off = tavernHost.active.on((a) => heard.push(a))
  assert.equal(tavernHost.active.now(), true)
  window.active = false
  for (const tell of window.told) tell(false)
  assert.deepEqual([tavernHost.active.now(), heard], [false, [false]])
  off()
  window.active = true
  for (const tell of window.told) tell(true)
  assert.deepEqual([tavernHost.active.now(), heard], [true, [false]])

  // a plain load is no recovery; the load Go makes after the page's process ended is marked in its address
  assert.equal(tavernHost.recovered, false)
  const opened = loopback.inboxes.length
  assert.equal(load({ search: "?recovered=1" }).host.recovered, true)

  // The desktop loopback: every load opens its inbox once, the reloaded page too, and a request on it runs through
  // that page's own server. Drive the inbox directly, then exercise the route Go admits.
  const readLoopbackBody = (a: Loopback["answers"][0]) =>
    a.head.bodyText !== undefined
      ? a.head.bodyText
      : a.head.body !== undefined
        ? Buffer.from(a.head.body, "base64").toString()
        : (a.body?.sent ?? []).map((s) => Buffer.from(s, "base64").toString()).join("")
  assert.equal(loopback.inboxes.length, opened + 1)
  loopback.inboxes.at(-1)!.push({ kind: "request", id: "7", method: "GET", target: "/host", headers: [] })
  await loopback.answered.promise
  const [hosted] = loopback.answers.splice(0)
  const hostedBody = readLoopbackBody(hosted)
  assert.deepEqual([hosted.id, hosted.head.status, JSON.parse(hostedBody).page], ["7", 200, true])
  loopback.answered = Promise.withResolvers()
  const version = "2026-07-28"
  const request = {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/list",
    params: {
      _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} },
    },
  }
  loopback.inboxes.at(-1)!.push({
    kind: "request",
    id: "8",
    method: "POST",
    target: "/mcp",
    headers: [
      ["content-type", "application/json"],
      ["accept", "application/json, text/event-stream"],
      ["mcp-method", request.method],
      ["mcp-protocol-version", version],
    ],
    bodyText: JSON.stringify(request),
  })
  await loopback.answered.promise
  const [responseTools] = loopback.answers.splice(0)
  assert.equal(responseTools.head.status, 200)
  assert.ok(
    JSON.parse(readLoopbackBody(responseTools)).result.tools.some((t: { name: string }) => t.name === "code.run"),
  )
  // the settings' loopback is Go's, by name
  for (const call of [
    () => tavernHost.loopback!.state(),
    () => tavernHost.loopback!.setEnabled(true),
    () => tavernHost.loopback!.setPort(0),
    () => tavernHost.loopback!.renewToken(),
  ])
    await call()
  assert.deepEqual(asked.splice(0), [
    ["Host.LoopbackState"],
    ["Host.SetLoopbackEnabled", true],
    ["Host.SetLoopbackPort", 0],
    ["Host.RenewLoopbackToken"],
  ])

  // A library that cannot be opened: the player is told in the page, in the interface's language, with the error as
  // it came, and every /api request fails with it. Nothing of this shows on a load that started.
  class Broken extends XMLHttpRequest {
    override send() {
      this.status = 500
      this.responseText = JSON.stringify({ error: "file is not a database" })
    }
  }
  for (const [languages, words] of [
    [undefined, /^The app could not start: its data could not be opened\.\nClose the app and open it again\./],
    [["zh-Hans-CN", "en"], /^应用没能启动：数据打不开。\n请关闭应用后重新打开。/],
  ] as const) {
    const broken = load({ xhr: Broken, languages: languages && [...languages] })
    assert.deepEqual([broken.shown.length, broken.shown[0]?.id, broken.shown[0]?.role], [1, "start-failure", "alert"])
    assert.match(broken.shown[0].text, words)
    assert.match(broken.shown[0].text, /\nfile is not a database$/)
    await assert.rejects(broken.api("/host"), /file is not a database/)
  }

  // A page that went away inside a write (reloaded, its process killed) leaves Go's one connection in a transaction:
  // the next page rolls it back on open and writes as before; what was committed is still there.
  db.exec("begin")
  ;({ api } = load())
  assert.equal(await (await api("/network/proxy")).json(), proxy)
  const listed = (await (await api("/stories")).json()) as { stories: { id: number }[] }
  assert.deepEqual(
    listed.stories.map((s) => s.id),
    [made.current],
  )
  const again = (await (
    await api("/stories", { method: "POST", headers: json, body: JSON.stringify({ card: "wuxia" }) })
  ).json()) as { current: number }
  const reopened = await api("/", {
    method: "POST",
    headers: { ...json, "x-tavern-story": String(again.current) },
    body: JSON.stringify({ kind: "greet" }),
  })
  assert.match(await reopened.text(), /^event: change$/m) // the opening's write is a transaction of its own
  if (schemeOrigin === "https://mygo.localhost") {
    const sent: string[] = []
    const received: string[] = []
    class Metered extends XMLHttpRequest {
      override send(body: string) {
        super.send(body)
        sent.push(body)
        received.push(this.responseText)
      }
    }
    const original = globalThis.XMLHttpRequest
    Object.assign(globalThis, { XMLHttpRequest: Metered })
    try {
      const page = new PageDatabase(":memory:")
      const calls = storyCalls(page, StoryId.make(again.current))
      const head = "共享的设定正文".repeat(30)
      const firstOnly = "第一轮独有的检查结果".repeat(12)
      const history: string[] = []
      const nodeRow = db.query("insert into node(story,id,json) values(?,?,'{}')")
      for (let i = 1; i <= traced + 1; i++) {
        nodeRow.run(again.current, i)
        const prose = `第${i}轮` + "山路".repeat(60)
        const call: Call = {
          kind: "call",
          phase: "narrate",
          msgs: [head, ...history.slice(-20)].map((content) => ({ role: "user", content })),
          out: prose,
          ms: 0,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }
        const recorded: Call = { ...call, phase: "record", msgs: [], out: i === 1 ? firstOnly : head }
        sent.length = received.length = 0
        // the store's filing (sqlite-stories.ts `store`): one read, then its steps in the store's one write batch
        batch(page, calls.file(NodeId.make(i), [call, recorded]))
        assert.equal(sent.length, 2, `write at node ${i}`)
        if (i > 1) assert.ok(!sent.some((body) => body.includes(head) || body.includes(history.at(-1)!)))
        history.push(prose)
        if ([5, 50, traced + 1].includes(i)) {
          sent.length = received.length = 0
          assert.deepEqual(calls.get(NodeId.make(i)), [call, recorded])
          assert.equal(sent.length, 1)
          assert.deepEqual(calls.list()[NodeId.make(i)], [call, recorded])
          assert.equal(sent.length, 2)
          assert.equal(received[1].split(head).length - 1, 1)
        }
      }
      const phases = db.query(
        "select json_extract(c.json,'$.call.phase') from call c join call_ref r on r.seq=c.seq join blob b on b.hash=r.hash where c.story=? and c.node=? and b.body=? order by c.seq",
      )
      assert.deepEqual(phases.values(again.current, traced + 1, head), [["narrate"], ["record"]])
      assert.deepEqual(phases.values(again.current, traced + 1, history.at(-1)!), [["narrate"]])
      assert.deepEqual(calls.get(NodeId.make(1)), [])
      assert.equal(db.query("select 1 from blob where body=?").get(firstOnly), null)
      // Every call from node 1 expired, but nodes 2..21 still refer to its prose.
      assert.ok(db.query("select 1 from blob where body=?").get(history[0]))
    } finally {
      Object.assign(globalThis, { XMLHttpRequest: original })
    }
  }
  db.close()
}

// The page as the app serves it (bundle.ts `withServer`): the watch inline, then the server, ahead of the client's own
// scripts whatever they are. The watch (failure.ts) says a start failed when the server's script throws or cannot be
// read, once, and says nothing of an error in an app that started.
test("the watch says a start failed, once, and leaves an app that started alone", async () => {
  const guard = await bundleGuard()
  assert.ok(!guard.includes("</script"), "the watch can be inlined in a script element")
  const html = withServer(
    '<head><meta charset="utf-8"><meta\n      name="viewport"\n      content="width=device-width, initial-scale=1, viewport-fit=cover"\n    /><script>theme()</script></head><body><script type="module" src="/a.js"></script>',
    guard,
  )
  const order = [
    "<meta",
    "minimum-scale=1, maximum-scale=1, user-scalable=no",
    `<script>${guard}</script>`,
    '<script type="module" src="/server.js">',
    "<script>theme()",
    "/a.js",
  ]
  assert.deepEqual(
    order.map((part) => html.indexOf(part)).toSorted((a, b) => a - b),
    order.map((part) => html.indexOf(part)),
  )
  assert.ok(order.every((part) => html.includes(part)))
  assert.throws(() => withServer("<p>no script</p>", guard), /no script/)

  class ErrorEvent {
    constructor(
      public error: unknown,
      public message = "",
      public target: unknown = null,
    ) {}
  }
  class HTMLScriptElement {
    constructor(public src: string) {}
  }
  const start = () => {
    const shown: string[] = []
    const listeners = new Set<(e: unknown) => void>()
    const page: Record<string, unknown> = {
      ErrorEvent,
      HTMLScriptElement,
      Error,
      navigator: { languages: ["en"] },
      addEventListener: (type: string, fn: (e: unknown) => void, capture: boolean) => {
        assert.deepEqual([type, capture], ["error", true]) // capture: a script that fails to load does not bubble
        listeners.add(fn)
      },
      removeEventListener: (_type: string, fn: (e: unknown) => void) => void listeners.delete(fn),
      document: {
        getElementById: () => (shown.length ? {} : null),
        createElement: () => {
          const el = {
            text: "",
            style: {},
            setAttribute() {},
            set textContent(t: string) {
              el.text = t
            },
            append: (child: { text: string }) => void (el.text += (el.text ? "\n" : "") + child.text),
          }
          return el
        },
        body: { append: (el: { text: string }) => void shown.push(el.text) },
      },
    }
    page["globalThis"] = page
    runInNewContext(guard, page)
    return { shown, page, fire: (e: unknown) => [...listeners].forEach((fn) => fn(e)), listening: () => listeners.size }
  }
  const threw = start()
  threw.fire(new ErrorEvent(new Error("Can't find variable: structuredClone")))
  threw.fire(new ErrorEvent(new Error("a second error, of the first")))
  assert.deepEqual(threw.shown, [
    "The app could not start: its program failed to load.\n" +
      "Close the app and open it again. If this keeps happening, update to the latest version.\n" +
      "Can't find variable: structuredClone",
  ])
  const unread = start()
  unread.fire({ target: new HTMLScriptElement("mygo://localhost/server.js") })
  assert.match(unread.shown[0], /failed to load\.\n.*\nmygo:\/\/localhost\/server\.js$/)
  const other = start()
  other.fire({ target: { src: "/favicon.svg" } }) // a picture that failed to load is no failed start
  assert.deepEqual(other.shown, [])
  const running = start()
  running.page["tavernStarted"] = true // entry.ts `started`
  running.fire(new ErrorEvent(new Error("ResizeObserver loop completed with undelivered notifications")))
  assert.deepEqual([running.shown, running.listening()], [[], 0], "an app that started is left alone, and unwatched")
})

test.each([
  ["https://mygo.localhost", undefined],
  ["mygo://localhost", "null"], // WHATWG URL opaque origin
  ["mygo://localhost", "mygo://localhost"], // WebKit SecurityOrigin serialization
])("the whole page lifecycle over %s, its origin %s", (scheme, origin) => verifyOrigin(scheme, origin))

// Go's closed list of media types (media.go `mediaFormats`) is the runtime's (MEDIA_FORMATS), entry for entry.
test("Go serves the same media formats as the runtime declares", async () => {
  const go = await Bun.file(new URL("../media.go", import.meta.url)).text()
  const table = /var mediaFormats = map\[string\]string\{([^}]*)\}/.exec(go)?.[1]
  assert.ok(table, "media.go declares mediaFormats")
  const entries = [...table.matchAll(/"([^"]+)":\s*"([^"]+)"/g)].map(([, ext, mime]) => [ext, mime])
  assert.deepEqual(
    Object.fromEntries(entries),
    Object.fromEntries(Object.entries(MEDIA_FORMATS).map(([ext, f]) => [ext, f.mime])),
  )
  assert.equal(entries.length, Object.keys(MEDIA_FORMATS).length)
})
