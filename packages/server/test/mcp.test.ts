// The tavern's MCP door with the official SDK's client (#352, M4): over Streamable HTTP on a real listener, in the
// modern revision and a legacy one; the same server over stdio is mcp-stdio.test.ts.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { defineOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { Effect, Exit, Fiber, Schema } from "effect"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { app, listen } from "../src/listener.ts"
import { CODE, createAsker, McpError } from "../src/mcp/protocol.ts"
import { MCP_TOOLS, outsideDoor } from "../src/outside-door.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { handle } from "../src/serve.ts"
import { shelf } from "../src/shelf.ts"

const TOKEN = "a-token-only-the-operator-holds"
const sandbox = await prepareBunSandbox()

/** A write only this test has (the catalog's own land with M3): renames a card by id at a revision. */
const renameOp = defineOp({
  name: "cards.rename",
  title: "Rename a card",
  description: "Renames a card on the shelf (test only).",
  input: Schema.Struct({ id: Schema.String, revision: Schema.Int, title: Schema.String }),
  output: Schema.Struct({ id: Schema.String, title: Schema.String }),
  effects: { mutatesAsset: true },
  tier: "direct",
  changes: (o) => [{ kind: "card", id: o.id }],
  run: ({ id, title }) => Effect.succeed({ id, title }),
})

const served = async (scope: "readonly" | "workspace" | "admin" = "readonly") => {
  const data = open(":memory:")
  shelf(data).install(chat, { via: "file" }, { replace: true })
  const lib = library({ data, preparePure: sandbox.preparePure, runCodeModeEffect: sandbox.runCodeModeEffect })
  lib.outside.settings.write({ scope })
  const handler = outsideDoor(lib, handle(lib, {}), {
    admit: { kind: "token", token: TOKEN },
    version: "test",
    tools: [...MCP_TOOLS, renameOp],
  })
  const server = listen(app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }), "127.0.0.1", 0)
  const url = `http://127.0.0.1:${server.port}`
  return {
    lib,
    handler,
    url,
    [Symbol.asyncDispose]: async () => {
      await server.stop(true)
      data.close()
    },
  }
}

const connect = async (
  url: string,
  {
    mode = { pin: "2026-07-28" },
    elicit,
    token = TOKEN,
  }: { mode?: "legacy" | { pin: string }; elicit?: (message: string) => boolean; token?: string } = {},
) => {
  const client = new Client(
    { name: "tavern-test", version: "1.0.0" },
    { capabilities: elicit ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode } },
  )
  if (elicit)
    client.setRequestHandler("elicitation/create", async (request) => ({
      action: "accept",
      content: { approve: elicit(String(request.params.message)) },
    }))
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  )
  return client
}

test("a modern client discovers, lists and calls with structured output", async () => {
  await using t = await served()
  const client = await connect(t.url)
  const { tools } = await client.listTools()
  const names = new Set(tools.map((tool) => tool.name))
  assert.ok(names.has("docs.search") && names.has("cards.validate"))
  assert.ok(names.has("catalog.search") && names.has("code.run"))
  const validate = tools.find((tool) => tool.name === "cards.validate")!
  assert.equal(validate.annotations?.readOnlyHint, true)
  assert.ok(validate.outputSchema)
  const result = await client.callTool({ name: "cards.validate", arguments: { card: chat } })
  assert.equal(result.isError, false)
  assert.equal((result.structuredContent as { ok: boolean }).ok, true)
  await client.close()
})

test("a legacy client initializes, lists and calls the same tools; its session is the tavern's seal", async () => {
  await using t = await served()
  const client = await connect(t.url, { mode: "legacy" })
  const { tools } = await client.listTools()
  assert.ok(tools.some((tool) => tool.name === "docs.search"))
  const found = await client.callTool({ name: "docs.search", arguments: { query: "card", limit: 2 } })
  assert.equal(found.isError, false)
  assert.ok((found.structuredContent as { hits: unknown[] }).hits.length > 0)
  await client.close()
})

test("the door wants the token, POST alone, and headers that match the body", async () => {
  await using t = await served()
  const at = `${t.url}/mcp`
  const body = (method: string, params: object = {}) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    })
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
  }
  const anonymous = await fetch(at, {
    method: "POST",
    headers: { ...headers, "mcp-method": "tools/list" },
    body: body("tools/list"),
  })
  assert.equal(anonymous.status, 401)
  const auth = { ...headers, authorization: `Bearer ${TOKEN}` }
  assert.equal((await fetch(at, { headers: auth })).status, 405)
  const wrongName = await fetch(at, {
    method: "POST",
    headers: { ...auth, "mcp-method": "tools/call", "mcp-name": "docs.read" },
    body: body("tools/call", { name: "docs.search", arguments: { query: "x" } }),
  })
  assert.equal(wrongName.status, 400)
  assert.equal(((await wrongName.json()) as { error: { code: number } }).error.code, -32020)
  const unknown = await fetch(at, {
    method: "POST",
    headers: { ...auth, "mcp-method": "nope/nope" },
    body: body("nope/nope"),
  })
  assert.equal(unknown.status, 404)
  assert.equal(((await unknown.json()) as { error: { code: number } }).error.code, -32601)
  const old = await fetch(at, {
    method: "POST",
    headers: { ...auth, "mcp-protocol-version": "2024-11-05", "mcp-method": "tools/list" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  })
  assert.equal(old.status, 400)
  const crossSite = await fetch(at, {
    method: "POST",
    headers: { ...auth, "mcp-method": "tools/list", origin: "https://elsewhere.example" },
    body: body("tools/list"),
  })
  assert.equal(crossSite.status, 403)
})

test("a write the scope denies is refused; one it asks about is put to the person through the client", async () => {
  {
    await using t = await served("readonly")
    const client = await connect(t.url, { elicit: () => true })
    const denied = await client.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "x" } })
    assert.equal(denied.isError, true)
    await client.close()
  }
  await using t = await served("workspace")
  const asked: string[] = []
  const yes = await connect(t.url, { elicit: (m) => (asked.push(m), true) })
  const renamed = await yes.callTool({
    name: "cards.rename",
    arguments: { id: chat.id, revision: 1, title: "Renamed" },
  })
  assert.equal(renamed.isError, false)
  assert.deepEqual(renamed.structuredContent, { id: chat.id, title: "Renamed" })
  assert.match(asked[0], /cards\.rename/)
  const no = await connect(t.url, { elicit: () => false })
  const declined = await no.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "No" } })
  assert.equal(declined.isError, true)
  const legacy = await connect(t.url, { mode: "legacy", elicit: () => true })
  const viaRequest = await legacy.callTool({
    name: "cards.rename",
    arguments: { id: chat.id, revision: 1, title: "Old" },
  })
  assert.equal(viaRequest.isError, false)
  for (const c of [yes, no, legacy]) await c.close()
})

test("an asked write with no way to ask is refused at once; a player at the client answers it instead", async () => {
  await using t = await served("workspace")
  const mute = await connect(t.url)
  const refused = await mute.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "x" } })
  assert.equal(refused.isError, true)
  assert.match(JSON.stringify(refused.content), /no one is there to approve it/)
  // a running client on the live stream: the question reaches it, the player answers
  const live = await fetch(`${t.url}/api/live`)
  const reader = live.body!.getReader()
  const call = mute.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "Desk" } })
  let seen = ""
  let ask: { id: string } | undefined
  while (!ask) {
    seen += new TextDecoder().decode((await reader.read()).value)
    const frame = seen.split("\n\n").find((f) => f.startsWith("data: ") && f.includes('"kind":"ask"'))
    if (frame) ask = (JSON.parse(frame.slice(6)) as { ask: { id: string } }).ask
  }
  const answered = await fetch(`${t.url}/api/live/answers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: ask.id, approved: true }),
  })
  assert.equal(answered.status, 204)
  assert.equal((await call).isError, false)
  await reader.cancel()
  await mute.close()
})

test("a scope lowered in settings binds a connected client's next call", async () => {
  await using t = await served("admin")
  const client = await connect(t.url)
  const first = await client.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "a" } })
  assert.equal(first.isError, false)
  const lowered = await fetch(`${t.url}/api/outside`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "readonly" }),
  })
  assert.equal(lowered.status, 200)
  const second = await client.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "b" } })
  assert.equal(second.isError, true)
  await client.close()
})

test("Code Mode runs one script that validates a batch of cards and previews a shelved one", async () => {
  await using t = await served()
  const client = await connect(t.url)
  const broken = { ...chat, id: "broken", greetings: "not a list" }
  const result = await client.callTool({
    name: "code.run",
    arguments: {
      script: `const cards = ${JSON.stringify([chat, broken])}
        const checked = []
        for (const card of cards) {
          const r = await host.cards.validate({ card })
          checked.push({ id: card.id, ok: r.ok, errors: r.errors })
        }
        const preview = await host.prompt.preview({ card: ${JSON.stringify(chat.id)} })
        return { checked, previewed: Array.isArray(preview.messages) }`,
    },
  })
  assert.equal(result.isError, false, JSON.stringify(result.content))
  const out = result.structuredContent as {
    value: { checked: { id: string; ok: boolean }[]; previewed: boolean }
    calls: { name: string }[]
  }
  assert.deepEqual(
    out.value.checked.map((c) => [c.id, c.ok]),
    [
      [chat.id, true],
      ["broken", false],
    ],
  )
  assert.equal(out.value.previewed, true)
  assert.deepEqual(
    out.calls.map((c) => c.name),
    ["cards.validate", "cards.validate", "prompt.preview"],
  )
  const search = await client.callTool({ name: "catalog.search", arguments: { query: "validate card" } })
  assert.equal((search.structuredContent as { results: { name: string }[] }).results[0].name, "cards.validate")
  const inspect = await client.callTool({ name: "catalog.inspect", arguments: { names: ["cards.validate"] } })
  const [validate] = (inspect.structuredContent as { operations: { tool?: string; script?: string; input: string }[] })
    .operations
  assert.deepEqual([validate.tool, validate.script], ["cards.validate", "host.cards.validate"])
  assert.match(validate.input, /card:/)
  await client.close()
})

test("the focus is a resource a client reads and hears change; a write is heard by the running client", async () => {
  await using t = await served("admin")
  const client = await connect(t.url)
  const { resources } = await client.listResources()
  assert.ok(resources.some((r) => r.uri === "tavern://ui/active"))
  assert.ok(resources.some((r) => r.uri === `tavern://cards/${chat.id}`))
  const docs = resources.filter((r) => r.uri.startsWith("tavern://docs/")).map((r) => r.uri)
  assert.ok(docs.includes("tavern://docs/skill/card-author"))
  assert.ok(docs.includes("tavern://docs/handbook/runtime"))
  for (const uri of docs) assert.match(uri, /^tavern:\/\/docs\/(handbook|skill)\//)
  const page = await client.readResource({ uri: "tavern://docs/handbook/runtime" })
  assert.match((page.contents[0] as { text: string }).text, /StageView/)
  const before = await client.readResource({ uri: "tavern://ui/active" })
  assert.deepEqual(JSON.parse((before.contents[0] as { text: string }).text), { focus: null, at: null })
  const heard = Promise.withResolvers<string>()
  client.setNotificationHandler("notifications/resources/updated", (n) => heard.resolve(String(n.params.uri)))
  const subscription = await client.listen({ resourceSubscriptions: ["tavern://ui/active"] })
  assert.deepEqual(subscription.honoredFilter.resourceSubscriptions, ["tavern://ui/active"])
  const focus = await fetch(`${t.url}/api/live/focus`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page: "card", card: chat.id }),
  })
  assert.equal(focus.status, 204)
  assert.equal(await heard.promise, "tavern://ui/active")
  const after = await client.readResource({ uri: "tavern://ui/active" })
  assert.deepEqual(JSON.parse((after.contents[0] as { text: string }).text).focus, { page: "card", card: chat.id })
  // the player's client hears what an outside write changed
  const live = await fetch(`${t.url}/api/live`)
  const reader = live.body!.getReader()
  await reader.read() // ": open"
  await client.callTool({ name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "Heard" } })
  let seen = ""
  while (!seen.includes('"kind":"changed"')) seen += new TextDecoder().decode((await reader.read()).value)
  const frame = seen.split("\n\n").find((f) => f.includes('"kind":"changed"'))!
  assert.deepEqual(JSON.parse(frame.slice(6)), { kind: "changed", changes: [{ kind: "card", id: chat.id }] })
  const detached = Promise.withResolvers<void>()
  const unwatch = t.lib.outside.live.watch((event) => {
    if (event.kind === "focus" && !t.lib.outside.live.focus().focus) detached.resolve()
  })
  await reader.cancel()
  await detached.promise
  unwatch()
  await subscription.close()
  await client.close()
})

test("closing a call's stream cancels it: the question it waits on is taken back", async () => {
  await using t = await served("workspace")
  const client = await connect(t.url)
  const live = await fetch(`${t.url}/api/live`)
  const reader = live.body!.getReader()
  const abort = new AbortController()
  const call = client.callTool(
    { name: "cards.rename", arguments: { id: chat.id, revision: 1, title: "x" } },
    { signal: abort.signal },
  )
  let seen = ""
  while (!seen.includes('"kind":"ask"')) seen += new TextDecoder().decode((await reader.read()).value)
  abort.abort()
  await assert.rejects(call)
  while (!seen.includes('"kind":"settled"')) seen += new TextDecoder().decode((await reader.read()).value)
  await reader.cancel()
  await client.close()
})

test("aborting a subscription request releases its watcher even when the body is never cancelled", async () => {
  await using t = await served()
  const watched = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<void>()
  const live = t.lib.outside.live
  const watch = live.watch
  live.watch = (on) => {
    const end = watch(on)
    watched.resolve()
    return () => {
      end()
      stopped.resolve()
    }
  }
  const abort = new AbortController()
  const res = await t.handler(
    new Request(t.url + "/mcp", {
      method: "POST",
      signal: abort.signal,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        accept: "text/event-stream",
        "mcp-method": "subscriptions/listen",
        "mcp-protocol-version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "subscriptions/listen",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
          notifications: { resourceSubscriptions: ["tavern://ui/active"] },
        },
      }),
    }),
  )
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  assert.equal((await reader.read()).done, false)
  await watched.promise
  abort.abort()
  assert.equal((await reader.read()).done, true)
  await stopped.promise
})

test("createAsker resolves answers, maps client errors, ignores unknown ids, and cleans up on interruption", async () => {
  let seq = 0
  const { ask, resolve } = createAsker(() => `req-${++seq}`)
  const sent: unknown[] = []
  const request = ask((message) => sent.push(message))

  // unknown response id is safely ignored
  assert.equal(resolve({ id: "missing", result: { ok: true } }), false)

  // successful resolution (also verifies numeric/string id matching via String(message.id))
  const okPromise = Effect.runPromise(request("elicitation/create", { message: "allow?" }))
  assert.deepEqual(sent[0], {
    jsonrpc: "2.0",
    id: "req-1",
    method: "elicitation/create",
    params: { message: "allow?" },
  })
  assert.equal(resolve({ id: "req-1", result: { action: "accept", content: { approve: true } } }), true)
  assert.deepEqual(await okPromise, { action: "accept", content: { approve: true } })
  // duplicate delivery after resolution is ignored
  assert.equal(resolve({ id: "req-1", result: { action: "decline" } }), false)

  // numeric id matching via String(message.id)
  const numeric = createAsker(() => "42")
  const numericPromise = Effect.runPromise(numeric.ask(() => {})("elicitation/create", {}))
  assert.equal(numeric.resolve({ id: 42, result: { action: "accept" } }), true)
  assert.deepEqual(await numericPromise, { action: "accept" })

  // client error response maps to McpError with CODE.internal
  const errExitPromise = Effect.runPromiseExit(request("elicitation/create", { message: "fail?" }))
  assert.equal(resolve({ id: "req-2", error: { code: -32000, message: "boom" } }), true)
  const errExit = await errExitPromise
  assert.equal(Exit.isFailure(errExit), true)
  if (Exit.isFailure(errExit)) {
    const err = errExit.cause.reasons.find((r) => r._tag === "Fail")?.error
    assert.ok(err instanceof McpError)
    assert.equal(err.code, CODE.internal)
    assert.equal(err.message, "the client could not answer")
  }

  // fiber interruption removes pending entry
  const fiber = Effect.runFork(request("elicitation/create", { message: "cancel?" }))
  assert.equal(sent.length, 3)
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(resolve({ id: "req-3", result: { action: "accept" } }), false)
})
