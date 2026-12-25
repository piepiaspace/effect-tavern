// Regression tests for Round 4A server changes:
// 1. Selective HTTP caching (`ETag` / `304 Not Modified` / `immutable`) on version-reliable routes:
//    - `GET /chats/:id/blobs/:hash` (immutable + 304 without reading blob body + cross-chat 404 isolation)
//    - `GET /models/names` (ETag from version + 304)
//    - `GET /nodes` (ETag from revision + configVersion + Vary: x-tavern-story + 304 + invalidation on turn & card edit)
// 2. `GET /turn` idle 204 includes `x-tavern-revision` header.
// 3. Large upload fast-reject via `Content-Length` without reading chunks and zero-copy pre-read path on `POST /cards`.
// 4. SSE backpressure (`streamResponse` stops pulling when downstream stalls and cleans up promptly on cancel).
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { fake } from "@effect-tavern/provider"
import { defineOp, type AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { BUNDLE_UPLOAD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect, Schema } from "effect"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { ifNoneMatchMatches } from "../src/http-etag.ts"
import { library } from "../src/library.ts"
import { handle, SLACK } from "../src/serve.ts"
import { call, post, sse, turns } from "./chat-driver.ts"
import { withServer } from "./helpers.ts"

const BIG = Array.from({ length: 2500 }, (_, i) => `line ${i}: ${"x".repeat(32)}`).join("\n")

const dump = defineOp({
  name: "docs.dumpCache",
  title: "Dump for cache test",
  description: "Returns a large blob stored by hash.",
  input: Schema.Struct({}),
  output: Schema.String,
  effects: {},
  tier: "direct",
  run: () => Effect.succeed(BIG),
})

test("GET /chats/:id/blobs/:hash emits immutable ETag, answers 304 without reading blob body, and keeps chat isolation", async () => {
  const data = open(":memory:")
  let n = 0
  const m = fake(turns(() => (n++ === 0 ? call("docs_dumpCache", {}, "c1") : { text: "done" })))
  const lib = library({ data, chatOps: [...catalog, dump as AnyOp], model: () => m })
  let blobReads = 0
  const origBlob = lib.chats.blob
  lib.chats.blob = (id, hash) => {
    blobReads++
    return origBlob(id, hash)
  }
  try {
    await withServer(lib, async (base) => {
      const s1 = sse(await post(`${base}/chats`, { input: { text: "dump" }, settings: { mode: "agent" } }))
      const { conversation: c1 } = await s1.until("created")
      await s1.rest()

      const s2 = sse(await post(`${base}/chats`, { input: { text: "other" } }))
      const { conversation: c2 } = await s2.until("created")
      await s2.rest()

      const view = (await (await fetch(`${base}/chats/${c1}`)).json()) as ChatView
      const toolPart = view.nodes[0].steps[0].parts.find((p) => p.type === "tool-call")
      assert.ok(toolPart && toolPart.type === "tool-call" && toolPart.call.output?.storage === "blob")
      const hash = toolPart.call.output.hash

      const first = await fetch(`${base}/chats/${c1}/blobs/${hash}`)
      assert.equal(first.status, 200)
      assert.equal(first.headers.get("etag"), `"${hash}"`)
      assert.equal(first.headers.get("cache-control"), "private, max-age=31536000, immutable")
      assert.equal(await first.text(), BIG)
      assert.equal(blobReads, 1)

      // Matching If-None-Match (exact and weak) returns 304 without reading the blob body!
      const notMod = await fetch(`${base}/chats/${c1}/blobs/${hash}`, {
        headers: { "if-none-match": `"${hash}"` },
      })
      assert.equal(notMod.status, 304)
      assert.equal(notMod.headers.get("etag"), `"${hash}"`)
      assert.equal(await notMod.text(), "")
      assert.equal(blobReads, 1, "304 on immutable chat blob must not read blob body")

      const weakNotMod = await fetch(`${base}/chats/${c1}/blobs/${hash}`, {
        headers: { "if-none-match": `W/"${hash}"` },
      })
      assert.equal(weakNotMod.status, 304)
      assert.equal(blobReads, 1)

      // Another chat naming the same hash with matching If-None-Match must still get 404!
      const cross = await fetch(`${base}/chats/${c2}/blobs/${hash}`, {
        headers: { "if-none-match": `"${hash}"` },
      })
      assert.equal(cross.status, 404)
    })
  } finally {
    data.close()
  }
})

test("GET /models/names and GET /nodes emit ETags, answer 304, invalidate on mutations, and GET /turn 204 sends x-tavern-revision", async () => {
  const data = open(":memory:")
  const m = fake((o) => defaultAnswer(readStage(o), { options: ["A"], state: { scene: { place: "P", present: [] } } }))
  const lib = library({ data, model: () => m })
  lib.cards.install({ ...chat, greetings: [{ text: "G" }] }, { via: "file" })
  const storyId = lib.stories.create(chat.id)
  const wire = handle(lib)
  try {
    // 1. GET /models/names ETag + 304
    const namesRes = await wire(new Request("http://tavern/models/names"))
    assert.equal(namesRes.status, 200)
    const namesEtag = namesRes.headers.get("etag")
    assert.ok(namesEtag && namesEtag.includes(lib.names().version))
    assert.equal(namesRes.headers.get("cache-control"), "no-cache")

    const names304 = await wire(new Request("http://tavern/models/names", { headers: { "if-none-match": namesEtag } }))
    assert.equal(names304.status, 304)
    assert.equal(await names304.text(), "")

    const namesMiss = await wire(
      new Request("http://tavern/models/names", { headers: { "if-none-match": '"names-stale"' } }),
    )
    assert.equal(namesMiss.status, 200)

    // 2. GET /nodes ETag + Vary + 304 + invalidation on turn and card edit
    const nodesHeaders = { "x-tavern-story": String(storyId) }
    const n1 = await wire(new Request("http://tavern/nodes", { headers: nodesHeaders }))
    assert.equal(n1.status, 200)
    const etag1 = n1.headers.get("etag")
    assert.ok(etag1)
    assert.equal(n1.headers.get("vary"), "x-tavern-story")
    assert.equal(n1.headers.get("cache-control"), "no-cache")

    const n1Cached = await wire(
      new Request("http://tavern/nodes", { headers: { ...nodesHeaders, "if-none-match": etag1 } }),
    )
    assert.equal(n1Cached.status, 304)
    assert.equal(await n1Cached.text(), "")

    // Another story at the same revision is not that one: its own nodes, whatever tag the browser holds
    const other = lib.stories.create(chat.id)
    const n1Other = await wire(
      new Request("http://tavern/nodes", { headers: { "x-tavern-story": String(other), "if-none-match": etag1 } }),
    )
    assert.equal(n1Other.status, 200)

    // GET /turn while idle returns 204 with current x-tavern-revision
    const idleTurn = await wire(new Request("http://tavern/turn", { headers: nodesHeaders }))
    assert.equal(idleTurn.status, 204)
    assert.equal(idleTurn.headers.get("x-tavern-revision"), lib.session(StoryId.make(storyId)).revision())

    // Advance story -> revision changes -> old ETag returns 200 with new ETag
    const turnRes = await wire(
      new Request("http://tavern/", {
        method: "POST",
        headers: nodesHeaders,
        body: JSON.stringify({ kind: "greet" }),
      }),
    )
    assert.equal(turnRes.status, 200)
    await turnRes.text()

    const n2 = await wire(new Request("http://tavern/nodes", { headers: { ...nodesHeaders, "if-none-match": etag1 } }))
    assert.equal(n2.status, 200)
    const etag2 = n2.headers.get("etag")
    assert.ok(etag2 && etag2 !== etag1)

    // Edit card (configVersion changes without story revision moving) -> old ETag returns 200 with new ETag
    const whole = lib.cards.whole(CardId.make(chat.id))
    lib.cards.save(CardId.make(chat.id), { ...whole.card, title: "Updated Title" }, whole.rev)
    const n3 = await wire(new Request("http://tavern/nodes", { headers: { ...nodesHeaders, "if-none-match": etag2 } }))
    assert.equal(n3.status, 200)
    assert.notEqual(n3.headers.get("etag"), etag2)
  } finally {
    data.close()
  }
})

test("Content-Length far past limit fast-rejects 413 without reading a single chunk from the body stream", async () => {
  const data = open(":memory:")
  const lib = library({ data })
  const wire = handle(lib)
  try {
    let pulls = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++
        c.enqueue(new Uint8Array(64))
      },
      cancel() {
        cancelled = true
      },
    })
    const res = await wire(
      new Request("http://tavern/cards", {
        method: "POST",
        headers: { "content-length": String(BUNDLE_UPLOAD_BYTES + SLACK + 1) },
        body,
        duplex: "half",
      } as RequestInit),
    )
    assert.equal(res.status, 413)
    assert.equal(((await res.json()) as { code: string }).code, "too-large")
    assert.equal(pulls, 0, "must fast-reject on Content-Length without pulling any chunk")
    assert.equal(cancelled, true, "must cancel the rejected body stream")

    // Valid card upload still succeeds via zero-copy pre-read path
    const okRes = await wire(
      new Request("http://tavern/cards?replace=1", {
        method: "POST",
        body: JSON.stringify(chat),
      }),
    )
    assert.equal(okRes.status, 200)
    assert.equal(((await okRes.json()) as { card: { id: string } }).card.id, chat.id)
  } finally {
    data.close()
  }
})

test("abandoned SSE stream cleans up promptly on cancel without stalling the run", async () => {
  const data = open(":memory:")
  const m = fake((o) => {
    const doc = readStage(o)
    return doc.phase === "narrate"
      ? { text: "word ".repeat(80), delay: 5 }
      : defaultAnswer(doc, { options: ["A"], state: { scene: { place: "P", present: [] } } })
  })
  const lib = library({ data, model: () => m })
  lib.cards.install(chat, { via: "file" })
  const storyId = lib.stories.create(chat.id)
  const wire = handle(lib, { keepaliveMs: 0 })
  try {
    const res = await wire(
      new Request("http://tavern/", {
        method: "POST",
        headers: { "x-tavern-story": String(storyId) },
        body: JSON.stringify({ kind: "advance", parent: null, input: { text: "go" } }),
      }),
    )
    assert.equal(res.status, 200)
    const reader = res.body!.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    // Cancel immediately mid-stream: server cleans up subscriber while the story's own turn finishes cleanly.
    await reader.cancel()
    const attached = await wire(new Request("http://tavern/turn", { headers: { "x-tavern-story": String(storyId) } }))
    if (attached.status === 200) await attached.text()
    assert.equal(lib.turn(StoryId.make(storyId)).busy, null)
    assert.equal(lib.session(StoryId.make(storyId)).log.nodes.size, 1)
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("ifNoneMatchMatches handles RFC 9110 weak comparison, wildcards, lists, and quoted commas", () => {
  assert.equal(ifNoneMatchMatches(undefined, '"abc"'), false)
  assert.equal(ifNoneMatchMatches(null, '"abc"'), false)
  assert.equal(ifNoneMatchMatches("*", '"abc"'), true)
  assert.equal(ifNoneMatchMatches('"abc"', '"abc"'), true)
  assert.equal(ifNoneMatchMatches('W/"abc"', '"abc"'), true)
  assert.equal(ifNoneMatchMatches('"abc"', 'W/"abc"'), true)
  assert.equal(ifNoneMatchMatches('W/"abc"', 'W/"abc"'), true)
  // Per RFC 9110 §8.8.3 weak indicator is case-sensitive ("W/", not "w/")
  assert.equal(ifNoneMatchMatches('w/"abc"', '"abc"'), false)
  assert.equal(ifNoneMatchMatches('"x", W/"abc", "y"', '"abc"'), true)
  // Commas inside quoted entity-tags must not split a tag in two
  assert.equal(ifNoneMatchMatches('"a,b", "c"', '"a,b"'), true)
  assert.equal(ifNoneMatchMatches('"a,b"', '"a"'), false)
  assert.equal(ifNoneMatchMatches('"other"', '"abc"'), false)
})
