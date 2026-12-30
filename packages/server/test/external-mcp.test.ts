import { chat } from "../../runtime/test/cards/index.ts"
import { printCard } from "@effect-tavern/runtime/support/author.ts"
import { host } from "../src/cli-host.ts"
import { handle } from "../src/serve.ts"

import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { fake, type FakeCall } from "@effect-tavern/provider"
import { mcpDouble } from "@effect-tavern/runtime/support/mcp-double.ts"
import { CardId, ExternalMcpId, SecretId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { hashBytes } from "@effect-tavern/runtime/src/storage.ts"
import { prose } from "@effect-tavern/runtime/src/journal.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { run } from "../bin/tavern.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { serveMedia } from "../src/serve-media.ts"
import { withTempDir, withServer } from "./helpers.ts"
import { call, post, sse, turns } from "./chat-driver.ts"

const id = ExternalMcpId.make("lab")
const mount = (...tools: string[]) => [{ serverId: id, tools }]
const owner = { story: () => StoryId.make(1) }
const echo = { name: "echo", call: () => ({ content: [{ type: "text", text: "hello" }] }) }

test("startup sweeps expired leases and a node adopts only its own run's staged hash", () =>
  withTempDir("mcp-leases-", async (dir) => {
    const data = open(dir + "/db")
    const db = new Database(data.file)
    const media = memoryMediaCas()
    const { chat, node } = data.chats.create({}, { input: { text: "draw" }, status: "pending", steps: [] })
    const stage = async (lease: string, n: number) => {
      const bytes = Uint8Array.of(n)
      const hash = hashBytes(bytes)
      await media.put(hash, bytes)
      data.media.stage(lease, chat.id, { hash, bytes: 1, ext: "png", mime: "image/png" })
      return hash
    }
    const expired = await stage("abandoned", 1)
    const shared = await stage("drawing", 2)
    await stage("other", 2)
    db.run("update media_stage set expires_at=0 where lease='abandoned'")
    const lib = library({ data, media })
    try {
      assert.equal(await media.has(expired), false)
      assert.equal(await media.has(shared), true)
      const held = Log.hold(data.chatStore(chat.id))
      // what a node holds is what its calls say they made; a path in its words holds nothing
      const drew = { toolCallId: "d", name: "mcp__lab__draw", input: {}, status: "completed" as const }
      const made = { hash: shared, ext: "png", mime: "image/png", kind: "image" as const }
      const amend = (text: string, ...media: (typeof made)[]) =>
        Log.amend(held.log, node.id, {
          steps: [
            {
              parts: [
                { type: "text", text },
                { type: "tool-call", call: { ...drew, ...(media.length && { media }) } },
              ],
            },
          ],
        })
      held.commit(amend("/__media/" + shared + ".png"), { node: node.id, calls: [], mediaLease: "drawing" })
      assert.deepEqual(db.query("select hash from node_media").values(), [])
      held.commit(amend("drawn", made), { node: node.id, calls: [], mediaLease: "drawing" })
      assert.deepEqual(db.query("select lease from media_stage").values(), [["other"]])
      assert.deepEqual(db.query("select hash from node_media").values(), [[shared]])
      held.commit(amend("discarded"))
      assert.deepEqual(db.query("select hash from node_media").values(), [])
      assert.equal(await media.has(shared), true)
      data.media.finish("other")
      assert.equal(await media.has(shared), false)
    } finally {
      await Effect.runPromise(lib.close)
      db.close()
      data.close()
    }
  }))

test("a story deleted while its media is being written leaves no bytes behind, and takes none another story shows", () =>
  withTempDir("mcp-race-", async (dir) => {
    using remote = mcpDouble({
      tools: [
        { name: "draw", call: () => ({ content: [{ type: "image", mimeType: "image/png", data: btoa("a lamp") }] }) },
      ],
    })
    const data = open(dir + "/db")
    const db = new Database(data.file)
    const pool = memoryMediaCas()
    const written = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const go = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let puts = 0
    const lib = library({
      data,
      media: {
        ...pool,
        put: async (hash, bytes) => {
          await pool.put(hash, bytes)
          const n = puts++
          written[n]?.resolve()
          await go[n]?.promise
        },
      },
    })
    try {
      await lib.externalMcp.put(id, { url: remote.url, name: "Lab" })
      const stories = [0, 1].map(() => data.stories.create(CardId.make("ferry")))
      const draw = (n: number) => {
        const [tool] = lib.externalMcp.forRole(() => mount("draw"), { story: () => stories[n] }).offer()
        return Effect.runPromise(Effect.flip(tool.call({}, `run-${n}`)))
      }
      const hash = hashBytes(new TextEncoder().encode("a lamp"))
      // both runs put the same picture and both stories go: whichever fails last takes it back
      const first = draw(0)
      await written[0].promise
      const second = draw(1)
      await written[1].promise
      for (const story of stories) lib.stories.del(story)
      go[0].resolve()
      assert.equal((await first).code, "media_error")
      assert.equal(await pool.has(hash), true, "the other run's put is still out")
      go[1].resolve()
      assert.equal((await second).code, "media_error")
      assert.deepEqual([pool.size(), db.query("select hash from media_blob").values()], [0, []])

      // one that something else points at stays
      const kept = data.stories.create(CardId.make("ferry"))
      await pool.put(hash, new TextEncoder().encode("a lamp"))
      data.media.stage("kept", kept, { hash, ext: "png", mime: "image/png", bytes: 6 })
      assert.equal((await draw(0)).code, "media_error")
      assert.equal(await pool.has(hash), true)
      data.media.finish("kept")
      assert.equal(pool.size(), 0)
    } finally {
      await Effect.runPromise(lib.close)
      db.close()
      data.close()
    }
  }))

for (const era of ["modern", "legacy"] as const)
  test(era + " HTTP discovery, SSE, cached offers, session expiry and malformed refresh", async () => {
    using remote = mcpDouble({ era, stream: true, tools: [echo, { name: "off" }] })
    const data = open(":memory:")
    const lib = library({ data })
    try {
      const reg = lib.externalMcp
      const entry = await reg.put(id, { url: remote.url, name: "Lab", off: ["off"] })
      assert.equal(
        entry.listing?.protocol,
        era === "modern" ? "2026-07-28" : "2025-11-25",
        JSON.stringify([entry, remote.requests]),
      )
      const port = reg.forRole(() => mount("echo", "off"), owner)
      const n = remote.requests.length
      const tools = port.offer()
      assert.deepEqual(
        tools.map((t) => t.wire),
        ["mcp__lab__echo"],
      )
      assert.equal(remote.requests.length, n)
      remote.expire()
      assert.equal((await Effect.runPromise(tools[0].call({}, "test"))).value, "hello")
      assert.equal(remote.of("tools/call").length, era === "modern" ? 1 : 2)
      assert.equal(remote.of("server/discover").length, 1)
      assert.ok(remote.requests.every((req) => !req.headers["traceparent"]))
      remote.setTools([echo, { name: "broken", inputSchema: { type: "array" } }])
      const failed = await reg.refresh(id)
      assert.equal(failed.problem?.code, "not-mcp")
      assert.deepEqual(failed.listing, entry.listing)
      await remote.kill()
      assert.equal((await reg.refresh(id)).problem?.code, "unreachable")
      assert.equal(port.offer().length, 1)
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  })

test("a malformed first listing offers nothing, mount order is stable and disabling a tool revokes old offers", async () => {
  using remote = mcpDouble({ tools: [echo, { name: "broken", inputSchema: { type: "array" } }] })
  const data = open(":memory:")
  const lib = library({ data })
  const reg = lib.externalMcp
  const other = ExternalMcpId.make("alpha")
  const port = reg.forRole(
    () => [...mount("echo", "next"), { serverId: other, tools: ["echo", "next"] }, ...mount("echo")],
    owner,
  )
  try {
    const config = { url: remote.url, name: "Lab" }
    assert.equal((await reg.put(id, config)).problem?.code, "not-mcp")
    assert.deepEqual(port.offer(), [])
    remote.setTools([echo, { name: "next" }])
    await reg.refresh(id)
    await reg.put(other, { ...config, off: ["next"] })
    const offered = port.offer()
    assert.deepEqual(
      offered.map((f) => f.wire),
      ["mcp__lab__echo", "mcp__lab__next", "mcp__alpha__echo"],
    )
    const heard = remote.requests.length
    await reg.put(id, { ...config, name: "Lab 2" })
    await reg.put(id, { ...config, off: ["echo"] })
    assert.equal(remote.requests.length, heard, "a name or a tool switched off is no reason to ask the server")
    assert.equal((await Effect.runPromise(Effect.flip(offered[0].call({}, "stale")))).code, "unavailable")
    assert.equal(remote.of("tools/call").length, 0)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("Author calls a granted external tool directly, keeps its image and audio by structure and releases the last owner's bytes", () =>
  withTempDir("mcp-media-", async (dir) => {
    const image = new Uint8Array([137, 80, 78, 71])
    const hash = hashBytes(image)
    const uri = "/__media/" + hash + ".png"
    using remote = mcpDouble({
      tools: [
        {
          name: "draw",
          call: () => ({
            content: [
              { type: "image", mimeType: "image/png", data: btoa(String.fromCharCode(...image)) },
              { type: "audio", mimeType: "audio/wav", data: "YWJj" },
              { type: "image", mimeType: "image/unknown", data: "YWJj" },
            ],
          }),
        },
      ],
    })
    const data = open(dir + "/db")
    const media = memoryMediaCas()
    const requests: FakeCall[] = []
    const model = fake(turns((o) => (requests.push(o) === 1 ? call("mcp__lab__draw", {}, "image") : { text: "done" })))
    const lib = library({ data, media, model: () => model })
    try {
      await withServer(lib, async (base) => {
        const saved = await post(base + "/external-mcp/lab", { url: remote.url, name: "Lab" }, "PUT")
        assert.ok(saved.ok, await saved.text())
        lib.agents.set("builtin:author", { externalMcp: mount("draw") })
        const s = sse(
          await post(base + "/chats?answers=1", {
            input: { text: "draw" },
            settings: { mode: "agent" },
          }),
        )
        const { conversation } = await s.until("created")
        const frames = await s.rest()
        assert.equal(
          frames.some((f) => f.kind === "ask"),
          false,
        )
        assert.equal(remote.of("tools/call").length, 1)
        const sent = JSON.stringify(requests[1]?.prompt.at(-1))
        assert.match(sent, /media:1.*image\/png.*media:2.*audio\/wav/)
        assert.doesNotMatch(sent, /iVBORw|YWJj|"0":137|__media/)
        assert.ok(!sent.includes(hash), "the model is given a handle, never the object's name")
        const kept = data
          .chatStore(conversation)
          .read()!
          .nodes[0].steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? (p.call.media ?? []) : [])))
        assert.deepEqual(
          kept.map((m) => [m.kind, m.ext, m.mime]),
          [
            ["image", "png", "image/png"],
            ["audio", "wav", "audio/wav"],
          ],
        )
        assert.equal(data.media.blobs().length, 2)
        const res = await serveMedia(new Request(base + uri), media)
        assert.deepEqual(new Uint8Array(await res!.arrayBuffer()), image)
        data.chats.del(conversation)
        assert.deepEqual(data.media.blobs(), [])
        assert.equal(await media.has(hash), false)
      })
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }))

test("external-mcp CLI add, list, refresh and remove", () =>
  withTempDir("mcp-cli-", async (dir) => {
    using remote = mcpDouble({ tools: [echo] })
    const cli = async (...args: string[]) => {
      let out = "",
        err = ""
      const code = await run(["--json", "external-mcp", ...args], {
        env: { DATA: dir, MODEL: "fake" },
        cwd: dir,
        home: dir,
        out: { write: (s) => void (out += s) },
        err: { write: (s) => void (err += s) },
      })
      assert.equal(code, 0, err)
      return JSON.parse(out)
    }
    assert.equal((await cli("add", id, "--url", remote.url)).id, id)
    assert.equal((await cli("list"))[0].listing.tools[0].name, "echo")
    assert.equal((await cli("refresh", id)).listing.protocol, "2026-07-28")
    assert.deepEqual(await cli("remove", id), [])
  }))

test("what Worldkeeper's outside tools draw reaches the Narrator as words alone, and is let go of with its run", async () => {
  using remote = mcpDouble({
    tools: [
      {
        name: "draw",
        call: (input) => ({
          content: [
            { type: "text", text: (input as { subject: string }).subject + " lights" },
            { type: "image", mimeType: "image/png", data: btoa((input as { subject: string }).subject) },
          ],
        }),
      },
    ],
  })
  const data = open(":memory:")
  const media = memoryMediaCas()
  const requests: FakeCall[] = []
  const said = (o: FakeCall) => JSON.stringify(o.prompt)
  const model = fake((o) => {
    data.media.sweep()
    switch (requests.push(o)) {
      case 1:
        return call("mcp__lab__draw", { subject: "harbour" }, "first")
      case 2:
        return call("mcp__lab__draw", { subject: "gull" }, "second")
      case 3:
        assert.equal(data.media.blobs().length, 2, "both drawings wait on the choice")
        return call("commit", { deliver: [], external: ["ext-1"] }, "found")
      default:
        assert.match(said(o), /harbour lights/)
        assert.doesNotMatch(said(o), /__media|[0-9a-f]{64}/)
        return { text: "The harbour lights come on." }
    }
  })
  const lib = library({ data, media, model: () => model })
  try {
    const h = host(handle(lib))
    await h.externalMcp.put(id, { url: remote.url, name: "Lab" })
    await h.install(
      printCard({
        ...chat,
        lore: [],
        pipeline: { lookup: true, narrate: true, polish: false, theater: false, record: false, offstage: false },
      }),
    )
    const story = await h.create(chat.id)
    lib.agents.set("builtin:worldkeeper", { externalMcp: mount("draw") })
    await h.submit(story, { kind: "advance", input: { text: "draw the harbour" } }, () => {})
    const { head } = await h.timeline(story)
    const node = lib.session(story).log.nodes.get(head!)!
    const [harbour, gull] = ["harbour", "gull"].map((s) => hashBytes(new TextEncoder().encode(s)))
    assert.equal(node.proseStatus, "generated")
    assert.equal(prose(node), "The harbour lights come on.")
    assert.doesNotMatch(JSON.stringify(node), /__media/)
    assert.deepEqual(
      node.externalEvidence?.map((e) => [e.serverId, e.tool, e.text.includes("harbour lights")]),
      [[id, "draw", true]],
    )
    assert.deepEqual(node.frozenPlan?.externalMcp?.[0].stages, ["lookup"])
    assert.deepEqual(node.frozenPlan?.externalMcp?.[0].tools, ["mcp__lab__draw"])
    assert.ok(!JSON.stringify(node).includes(remote.url))
    assert.equal(requests.length, 4)
    assert.ok(!requests[3].tools?.some((t) => t.name === "mcp__lab__draw"))
    for (const request of requests.slice(0, 3)) {
      const tools = request.tools?.map((tool) => tool.name) ?? []
      assert.ok(tools.includes("mcp__lab__draw"), tools.join(", "))
      assert.ok(tools.includes("commit"), tools.join(", "))
    }
    const trace = data
      .calls(story)
      .get(head!)
      .flatMap((c) => c.trace ?? [])
      .flatMap((m) => (m.external ? [m.external] : []))
    assert.deepEqual(
      trace,
      [harbour, gull].map((hash) => ({
        serverId: id,
        tool: "draw",
        media: [{ hash, ext: "png", mime: "image/png", kind: "image" }],
      })),
    )
    assert.deepEqual([await media.has(harbour), await media.has(gull)], [false, false])
    assert.deepEqual(data.media.blobs(), [])
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("role grants outlive a server's proxy, header and secret, and end with its URL", async () => {
  using remote = mcpDouble({ tools: [echo] })
  using moved = mcpDouble({ tools: [echo] })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const secret = SecretId.make("key")
    data.secrets.put({ name: "test", id: secret, type: "api_key", value: "first-secret" })
    const held = () =>
      lib.externalMcp.forRole(() => data.agents.list()["builtin:worldkeeper"]?.externalMcp ?? [], owner)
    let config: Parameters<typeof lib.externalMcp.put>[1] = { url: remote.url, name: "Lab" }
    await lib.externalMcp.put(id, config)
    lib.agents.set("builtin:worldkeeper", { externalMcp: mount("echo") })
    for (const change of [{ secret }, { header: "x-key" }, { proxy: false as const }]) {
      config = { ...config, ...change }
      await lib.externalMcp.put(id, config)
      const [tool] = held().offer()
      assert.ok(tool, JSON.stringify(change))
      assert.equal((await Effect.runPromise(tool.call({}, "run"))).value, "hello")
    }
    assert.equal(remote.of("tools/call").at(-1)!.headers["x-key"], "first-secret")
    await lib.externalMcp.put(id, { ...config, url: moved.url })
    assert.deepEqual(held().offer(), [])
    assert.equal(data.agents.list()["builtin:worldkeeper"]?.externalMcp, undefined)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("custom header reads rotated secrets on a live session, redacts echoes, never retries failed calls", async () => {
  const secret = SecretId.make("key")
  using remote = mcpDouble({
    era: "legacy",
    tools: [{ name: "echo", call: (_, h) => ({ isError: true, content: [{ type: "text", text: h.get("x-key") }] }) }],
  })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const set = (value: string) => data.secrets.put({ name: "test", id: secret, type: "api_key", value })
    set("first-secret")
    const s = await lib.externalMcp.put(id, { url: remote.url, name: "Lab", secret, header: "x-key" })
    assert.ok(s.listing)
    set("second-secret")
    const tool = lib.externalMcp.forRole(() => mount("echo"), owner).offer()[0]
    const error = await Effect.runPromise(Effect.flip(tool.call({}, "run")))
    assert.equal(error.code, "tool_error")
    assert.ok(!error.message.includes("second-secret"))
    assert.deepEqual(
      remote.of("tools/call").map((r) => r.headers["x-key"]),
      ["second-secret"],
    )
    assert.equal(remote.of("initialize").length, 1)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("CAS refresh cannot overwrite another URL, auth failure does not negotiate", async () => {
  const entered = Promise.withResolvers<void>(),
    proceed = Promise.withResolvers<void>()
  using slow = mcpDouble({
    tools: [echo],
    beforeList: () => {
      entered.resolve()
      return proceed.promise
    },
  })
  using auth = mcpDouble({ tools: [echo], auth: { header: "x-token", value: "private" } })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    const reg = lib.externalMcp
    const stale = reg.put(id, { url: slow.url, name: "old" })
    await entered.promise
    const next = await reg.put(id, { url: auth.url, name: "new" })
    assert.equal(next.problem?.code, "unauthorized")
    assert.equal(auth.requests.length, 1)
    proceed.resolve()
    await stale
    assert.deepEqual(reg.list(), [next])
    assert.deepEqual(reg.forRole(() => mount("echo")).offer(), [])
  } finally {
    proceed.resolve()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("Stop interrupts an unfinished HTTP tool without replaying it", async () => {
  const started = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  using remote = mcpDouble({
    tools: [
      {
        name: "hold",
        call: async () => {
          started.resolve()
          await waiting.promise
          return { content: [] }
        },
      },
    ],
  })
  const data = open(":memory:")
  const lib = library({ data, model: () => fake(() => call("mcp__lab__hold", {}, "hold")) })
  try {
    const entry = await lib.externalMcp.put(id, { name: "lab", url: remote.url })
    assert.ok(entry.listing)
    lib.agents.set("builtin:author", { externalMcp: mount("hold") })
    await withServer(lib, async (base) => {
      const s = sse(await post(base + "/chats", { input: { text: "hold" }, settings: { mode: "agent" } }))
      const { conversation } = await s.until("created")
      await started.promise
      lib.chats.stop(conversation)
      await s.rest()
      assert.equal(data.chatStore(conversation).read()!.nodes[0].status, "stopped")
      assert.equal(remote.of("tools/call").length, 1)
    })
  } finally {
    waiting.resolve()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("a lost response after dispatch is never retried", async () => {
  const dispatched = Promise.withResolvers<void>()
  using remote = mcpDouble({
    tools: [
      {
        name: "lose",
        call: () => {
          dispatched.resolve()
          return new Promise(() => {})
        },
      },
    ],
  })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    await lib.externalMcp.put(id, { name: "lab", url: remote.url })
    const [tool] = lib.externalMcp.forRole(() => mount("lose"), owner).offer()
    const result = Effect.runPromise(Effect.flip(tool.call({}, "lost")))
    await dispatched.promise
    await remote.kill()
    assert.equal((await result).code, "unreachable")
    assert.equal(remote.of("tools/call").length, 1)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("a refresh cannot broaden a role grant, and a call without an owner keeps text and declines media", async () => {
  using remote = mcpDouble({ tools: [echo] })
  const data = open(":memory:")
  const lib = library({ data })
  try {
    await lib.externalMcp.put(id, { name: "Lab", url: remote.url })
    const grants = () => lib.agents.get("builtin:author").externalMcp
    const port = lib.externalMcp.forRole(grants)
    assert.deepEqual(port.offer(), [])
    lib.agents.set("builtin:author", { externalMcp: mount("echo") })
    const read = data.externalMcp.list
    let reads = 0
    data.externalMcp.list = () => {
      reads++
      return read()
    }
    assert.equal(port.offer().length, 1)
    assert.equal(port.offer().length, 1)
    assert.equal(reads, 1)
    remote.setTools([
      echo,
      {
        name: "photo",
        call: () => ({
          content: [
            { type: "text", text: "photo" },
            { type: "image", mimeType: "image/png", data: "YWJj" },
          ],
        }),
      },
    ])
    await lib.externalMcp.refresh(id)
    assert.deepEqual(
      port.offer().map((f) => f.tool.name),
      ["echo"],
    )
    lib.agents.set("builtin:author", { externalMcp: mount("photo") })
    const photo = port.offer()[0]
    const result = await Effect.runPromise(photo.call({}, "no-owner"))
    assert.deepEqual(result, {
      media: [],
      value: { media: [{ unsupported: "image", bytes: 3 }], value: "photo" },
    })
    assert.deepEqual(data.media.blobs(), [])

    remote.setTools([echo])
    await lib.externalMcp.refresh(id)
    const role = lib.agents.get("builtin:author")
    lib.agents.set("builtin:author", { ...role.delta, works: { chat: { effort: "low" } } }, role.revision)
    assert.deepEqual(grants(), mount("photo"))
    assert.deepEqual(port.offer(), [])
    assert.throws(() => lib.agents.set("builtin:author", { externalMcp: mount("photo", "unknown") }), /lists no tool/)
    lib.agents.set("builtin:author", {})
    assert.throws(() => lib.agents.set("builtin:author", { externalMcp: mount("photo") }), /lists no tool/)
    assert.equal((await Effect.runPromise(Effect.flip(photo.call({}, "revoked")))).code, "unavailable")
    assert.equal(remote.of("tools/call").length, 1)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("removing a role grant while suspended closes the queued call and keeps the frozen tool surface", async () => {
  using remote = mcpDouble({ tools: [echo, { name: "later" }] })
  const data = open(":memory:")
  const items = [{ id: "go", question: "Proceed?", options: [{ id: "yes", label: "Yes" }] }]
  const requests: FakeCall[] = []
  const model = fake(
    turns((o) =>
      requests.push(o) === 1
        ? {
            text: "",
            toolCalls: [
              { name: "ask_user", input: { items }, id: "ask" },
              { name: "mcp__lab__echo", input: {}, id: "queued" },
            ],
          }
        : { text: "finished" },
    ),
  )
  const lib = library({ data, model: () => model })
  try {
    await lib.externalMcp.put(id, { name: "Lab", url: remote.url })
    lib.agents.set("builtin:author", { externalMcp: mount("echo") })
    await withServer(lib, async (base) => {
      const s = sse(await post(base + "/chats?answers=1", { input: { text: "echo" }, settings: { mode: "agent" } }))
      const { runId } = await s.until("run")
      const { conversation } = await s.until("created")
      const ask = await s.until("ask")
      lib.agents.set("builtin:author", { externalMcp: mount("later") })
      const answer = await post(base + "/chats/" + conversation + "/answers", {
        runId,
        ask: ask.ask,
        kind: "choice",
        answers: { go: { selected: ["yes"] } },
      })
      assert.equal(answer.ok, true)
      await s.rest()
      assert.equal(remote.of("tools/call").length, 0)
      assert.equal(requests.length, 2)
      assert.match(JSON.stringify(requests[1].prompt), /unavailable/)
      assert.ok(!requests[1].tools?.some((t) => t.name === "mcp__lab__later"))
      const node = data.chatStore(conversation).read()!.nodes[0]
      assert.deepEqual(node.run?.externalMcp, [id])
      assert.ok(node.run?.activeTools?.includes("mcp__lab__echo"))
      assert.equal(node.status, "generated")
    })
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})
