import assert from "node:assert/strict"
import { ExternalMcpId, type ExternalMcpServer, foreignToolName } from "@effect-tavern/runtime/src/external-mcp.ts"
import { EXECUTABLE_STAGES } from "@effect-tavern/runtime/src/plan.ts"
import { flush } from "solid-js"
import { afterEach, test } from "vite-plus/test"
import { registry } from "../src/atom.ts"
import { describe } from "../src/chat-activity.ts"
import {
  countText,
  editExternalMcp,
  ensureExternalMcp,
  externalMcp,
  externalMcpId,
  externalMedia,
  externalToolName,
  fetchExternalMcp,
  isHeaderName,
  isServerUrl,
  mountedStages,
  removeExternalMcp,
  requestTraces,
  shownServers,
  withChatMount,
  without,
  withStoryMount,
  withTools,
} from "../src/external-mcp.ts"

const art = ExternalMcpId.make("art")
const voice = ExternalMcpId.make("voice")
const server = (id: ExternalMcpId, over: Partial<ExternalMcpServer> = {}): ExternalMcpServer => ({
  id,
  name: "画室",
  url: "http://127.0.0.1:9000/mcp",
  listing: {
    at: 1,
    protocol: "2025-06-18",
    tools: [
      { name: "paint.scene", title: "绘制场景", inputSchema: {} },
      { name: "paint_scene", inputSchema: {} },
    ],
  },
  ...over,
})

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  registry.set(externalMcp, [])
})

test("an external call is said by its server's name and its tool's title", () => {
  registry.set(externalMcp, [server(art)])
  flush()
  assert.equal(externalToolName("mcp__art__paint_scene"), "画室 · 绘制场景")
  assert.equal(externalToolName("mcp__art__gone"), "画室 · gone")
  assert.equal(externalToolName("mcp__removed__sing"), "removed · sing")
  assert.equal(externalToolName("docs_read"), undefined)
  const line = describe({ name: "mcp__art__paint_scene", input: {} }, (kind, id) =>
    kind === "external" ? externalToolName(id) : undefined,
  )
  assert.deepEqual([line.verb, line.object], ["trace.external", "画室 · 绘制场景"])
})

test("a wire name the server had to cut still finds its tool, unless it could be one of several", () => {
  const long = "x".repeat(80)
  const tools = [...server(art).listing!.tools, { name: long, title: "长名", inputSchema: {} }]
  const list = (more: typeof tools) => {
    registry.set(externalMcp, [server(art, { listing: { ...server(art).listing!, tools: [...tools, ...more] } })])
    flush()
  }
  list([])
  const taken = foreignToolName(art, "paint_scene", new Set(["mcp__art__paint_scene"]))
  assert.equal(externalToolName(taken), "画室 · paint_scene")
  assert.equal(externalToolName(foreignToolName(art, long)), "画室 · 长名")
  list([{ name: `${long}y`, title: "更长", inputSchema: {} }])
  const cut = foreignToolName(art, long)
  assert.equal(externalToolName(cut), `画室 · ${cut.slice("mcp__art__".length)}`)
})

test("a result's pictures and sounds are found inline and in the kept head of a large one, each once", () => {
  const image = `/__media/${"a".repeat(64)}.png`
  const sound = `/__media/${"b".repeat(64)}.mp3`
  const value = { media: [{ uri: image, mimeType: "image/png" }, { uri: sound }, { uri: image }], value: "done" }
  const both = [
    { url: image, kind: "image" },
    { url: sound, kind: "audio" },
  ]
  assert.deepEqual(externalMedia("mcp__art__paint", value), both)
  assert.deepEqual(externalMedia("mcp__art__paint", JSON.stringify(value, null, 2), "tail"), both)
  assert.deepEqual(externalMedia("docs_read", value), [])
  assert.deepEqual(externalMedia("mcp__art__paint", `/__media/${"c".repeat(64)}.woff2`, null), [])
})

test("a server's id comes from its name, inside the id's pattern and free of the others", () => {
  assert.equal(externalMcpId("My Art_Studio", new Set()), "my-art-studio")
  assert.equal(externalMcpId("My Art_Studio", new Set(["my-art-studio"])), "my-art-studio-2")
  assert.equal(externalMcpId("画室", new Set()), "mcp")
  for (const name of ["--", "a".repeat(40), "abcdefghijklmnopqrstuvw x y"])
    for (const taken of [new Set<string>(), new Set([externalMcpId(name, new Set())])])
      assert.ok(ExternalMcpId.make(externalMcpId(name, taken)))
})

test("an address and a header name that cannot be sent are refused in the field", () => {
  assert.deepEqual(["https://a.b/mcp", "ftp://a.b", "a.b/mcp", "http://u:p@a.b", "http://a.b#x"].map(isServerUrl), [
    true,
    false,
    false,
    false,
    false,
  ])
  assert.deepEqual(["X-Api-Key", "钥匙", "two words"].map(isHeaderName), [true, false, false])
})

test("switching tools writes only what is off, and none off leaves no list", () => {
  const { id: _id, listing: _listing, ...payload } = server(art)
  const off = withTools(payload, ["paint.scene"], false)
  assert.deepEqual(off.off, ["paint.scene"])
  assert.equal(countText({ ...server(art), off: off.off }), "1 / 2")
  assert.equal("off" in withTools(off, ["paint.scene"], true), false)
})

test("mounts keep the other servers, drop removed ones, and empty out to nothing", () => {
  const servers = [{ id: art }, { id: voice }]
  assert.deepEqual(withChatMount([ExternalMcpId.make("gone"), voice], art, servers), [art, voice])
  assert.equal(withChatMount([art], art, servers), null)

  const all = withStoryMount({ narrate: "agent" }, art, "all", servers)
  assert.deepEqual(all, { narrate: "agent", externalMcp: [{ serverId: art }] })
  assert.deepEqual(mountedStages(all, art), EXECUTABLE_STAGES)
  const two = withStoryMount(all, voice, ["narrate"], servers)
  assert.deepEqual(two?.externalMcp, [{ serverId: art }, { serverId: voice, stages: ["narrate"] }])
  assert.deepEqual(withStoryMount(two, art, [], servers)?.externalMcp, [{ serverId: voice, stages: ["narrate"] }])
  assert.equal(withStoryMount({ externalMcp: [{ serverId: art }] }, art, [], servers), null)
})

test("an external call's record is not taken for a message of the request", () => {
  const external = { external: { serverId: "art", tool: "paint", mediaHashes: [] }, index: 9 } as never
  const own = { index: 0 } as never
  assert.equal(requestTraces([external]), undefined)
  assert.deepEqual(requestTraces([own, external]), [own])
})

test("edits made while one is out go as one later declaration, shown at once and sent without the listing", async () => {
  registry.set(externalMcp, [server(art)])
  const sent: Record<string, unknown>[] = []
  const gates: (() => void)[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Record<string, unknown>
    sent.push(body)
    await new Promise<void>((resolve) => gates.push(resolve))
    return Response.json({ ...body, id: art, listing: server(art).listing })
  }) as typeof fetch
  const turn = () => new Promise((resolve) => setTimeout(resolve))

  const first = editExternalMcp(art, (p) => ({ ...p, trusted: true }))
  await turn()
  const second = editExternalMcp(art, (p) => ({ ...p, name: "新画室" }))
  const third = editExternalMcp(art, (p) => withTools(p, ["paint.scene"], false))
  await turn()
  const shown = registry.get(shownServers)[0]
  assert.deepEqual([shown.trusted, shown.name, shown.off], [true, "新画室", ["paint.scene"]])
  gates.shift()!()
  await turn()
  gates.shift()!()
  assert.deepEqual(await Promise.all([first, second, third]), [true, true, true])
  assert.deepEqual(sent, [
    { name: "画室", url: "http://127.0.0.1:9000/mcp", trusted: true },
    { name: "新画室", url: "http://127.0.0.1:9000/mcp", trusted: true, off: ["paint.scene"] },
  ])
  assert.deepEqual(registry.get(externalMcp)[0].off, ["paint.scene"])
})

test("a refused edit shows what the server keeps, and a removed server is not written back", async () => {
  registry.set(externalMcp, [server(art, { trusted: true })])
  globalThis.fetch = (async () => Response.json({ message: "no" }, { status: 400 })) as unknown as typeof fetch
  assert.equal(await editExternalMcp(art, (p) => without(p, "trusted")), false)
  assert.equal(registry.get(shownServers)[0].trusted, true)

  const calls: string[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.push(init?.method ?? "GET")
    return Response.json([])
  }) as typeof fetch
  const gone = removeExternalMcp(art)
  const late = editExternalMcp(art, (p) => ({ ...p, name: "late" }))
  await Promise.all([gone, late])
  assert.deepEqual(calls, ["DELETE"])
  assert.deepEqual(registry.get(externalMcp), [])
})

test("on-demand loading retries after failure, coalesces concurrent opens, caches, and refreshes on demand", async () => {
  let hits = 0
  const gate = Promise.withResolvers<Response>()
  globalThis.fetch = (async () => {
    hits++
    if (hits === 1) return Response.json({ message: "down" }, { status: 503 })
    if (hits === 2) return gate.promise
    return Response.json([server(art), server(voice, { name: "语音" })])
  }) as unknown as typeof fetch

  await ensureExternalMcp()
  assert.equal(hits, 1)
  assert.deepEqual(registry.get(externalMcp), [])

  const a = ensureExternalMcp()
  const b = ensureExternalMcp()
  assert.equal(hits, 2)
  gate.resolve(Response.json([server(art)]))
  await Promise.all([a, b])
  assert.deepEqual(
    registry.get(externalMcp).map((s) => s.id),
    ["art"],
  )

  await ensureExternalMcp()
  assert.equal(hits, 2)

  await fetchExternalMcp()
  assert.equal(hits, 3)
  assert.deepEqual(
    registry.get(externalMcp).map((s) => s.id),
    ["art", "voice"],
  )
})
