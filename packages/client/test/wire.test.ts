import { test } from "vite-plus/test"
import { CardId, HatId, ModelId, PackId, PersonaId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import assert from "node:assert/strict"
import { TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import {
  attach,
  fetchPreview,
  listen,
  nameStory,
  pickStoryPack,
  pickStoryPersona,
  putHat,
  putPack,
  putPersona,
  saveCard,
  send,
  toggleAsset,
  wholeCard,
} from "../src/wire.ts"
import { putAgent, putBudget } from "../src/agent-wire.ts"
import { NARRATOR, withHat, withModel, WORLDKEEPER } from "../src/agents.ts"
import { clear, dismiss } from "../src/story-events.ts"
import { error, openStreams, stage, type Wire } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { agents, budget, stories } from "../src/library.ts"
import { rolesHost, rolesOn } from "./fixtures.ts"

const encoder = new TextEncoder()
const byteByByte = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    },
  })

let storyFetches = 0
let notifyStories: (() => void) | undefined
const waitStories = () =>
  new Promise<void>((resolve) => {
    notifyStories = resolve
  })

let nextStream: ((url: string, init?: RequestInit) => Response | Promise<Response>) | undefined
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  if (url === "/api/stories") {
    storyFetches++
    notifyStories?.()
    notifyStories = undefined
    return Response.json({ current: 1, stories: [] })
  }
  assert.ok(nextStream, `unexpected fetch: ${url}`)
  return nextStream(url, init)
}) as typeof fetch

test("Reuse the exact CLI byte-by-byte sample (Chinese UTF-8, CRLF, LF, attach)", async () => {
  // Reuse the exact CLI byte-by-byte sample (Chinese UTF-8, CRLF, LF, attach): decoded events match CLI identically.
  const sample =
    'event: attach\r\ndata: {"phase":null,"draft":null}\r\n\r\n' +
    'event: error\ndata: {"kind":"error","phase":"narrate","message":"错误"}\n\n'
  {
    const got: Wire[] = []
    let ended!: () => void
    const done = new Promise<void>((resolve) => {
      ended = resolve
    })
    const refreshed = waitStories()
    listen(
      async () => new Response(byteByByte(encoder.encode(sample))),
      (event) => {
        got.push(event)
        if (event.kind === "streamEnd") ended()
      },
    )
    await Promise.all([done, refreshed])
    assert.deepEqual(got, [
      { kind: "attach", phase: null, draft: null },
      { kind: "error", phase: "narrate", message: "错误" },
      { kind: "streamEnd" },
    ])
    assert.equal(registry.get(openStreams), 0)
    assert.equal(storyFetches, 1)
  }
})

test("Truncated final frame reports an incomplete event stream error and does not trigger a normal stories refresh", async () => {
  const got: Wire[] = []
  let ended!: () => void
  const done = new Promise<void>((resolve) => {
    ended = resolve
  })
  const fetchesBefore = storyFetches
  listen(
    async () =>
      new Response(
        byteByByte(encoder.encode('event: attach\r\ndata: {"phase":null,"draft":null}\r\n\r\ndata: {"kind":"change"}')),
      ),
    (event) => {
      got.push(event)
      if (event.kind === "streamEnd") ended()
    },
  )
  await done
  assert.equal(got[0]?.kind, "attach")
  assert.equal(got[1]?.kind, "error")
  assert.match(got[1].kind === "error" ? got[1].message : "", /incomplete event stream/)
  assert.equal(got[2]?.kind, "streamEnd")
  assert.equal(registry.get(openStreams), 0)
  assert.equal(storyFetches, fetchesBefore)
})

// Web attach()/send() end-to-end into the turn's atoms: a truncated final frame surfaces an error; an explicit abort does not.
test("Web attach()/send() end-to-end into the turn's atoms: a truncated final frame surfaces an error", async () => {
  clear()
  dismiss()
  registry.set(stories, { current: StoryId.make(1), stories: [] })
  const fetchesBefore = storyFetches
  nextStream = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode('event: stage\ndata: {"kind":"stage","phase":"narrate"}\n\ndata: {"kind":"delta"'))
          c.close()
        },
      }),
    )
  const close = send({ kind: "advance", input: { text: "hello" } })
  while (registry.get(error) === null) await Promise.resolve()
  assert.match(registry.get(error)!.message, /incomplete event stream/)
  assert.equal(registry.get(openStreams), 0)
  assert.equal(registry.get(stage), null)
  assert.equal(storyFetches, fetchesBefore)
  close()

  // Explicit abort mid-frame via attach() raises NO error, emits NO streamEnd, and resets openStreams.
  clear()
  dismiss()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled!: () => void
  const done = new Promise<void>((resolve) => {
    cancelled = resolve
  })
  nextStream = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
        cancel() {
          cancelled()
        },
      }),
    )
  const abortAttach = attach()
  while (!controller) await Promise.resolve()
  controller.enqueue(encoder.encode('event: attach\r\ndata: {"phase":"narrate","draft":null}\r\n\r\ndata: {"partial'))
  while (registry.get(stage) !== "narrate") await Promise.resolve()
  assert.equal(registry.get(openStreams), 1)
  abortAttach()
  await done
  assert.equal(registry.get(openStreams), 0)
  assert.equal(registry.get(error), null)
  assert.equal(storyFetches, fetchesBefore)
  clear()
})

test("Explicit abort through listen() emits neither error nor streamEnd", async () => {
  const got: Wire[] = []
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let cancelled!: () => void
  const done = new Promise<void>((resolve) => {
    cancelled = resolve
  })
  const fetchesBefore = storyFetches
  const close = listen(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
          },
          cancel() {
            cancelled()
          },
        }),
      ),
    (event) => got.push(event),
  )
  while (!controller) await Promise.resolve()
  controller.enqueue(encoder.encode('event: attach\r\ndata: {"phase":"narrate","draft":null}\r\n\r\ndata: {"cut'))
  while (got.length === 0) await Promise.resolve()
  close()
  await done
  assert.deepEqual(got, [{ kind: "attach", phase: "narrate", draft: null }])
  assert.equal(registry.get(openStreams), 0)
  assert.equal(storyFetches, fetchesBefore)
})

test("Explicit abort before open resolves raises no error, emits nothing, and cancels any late body", async () => {
  const got: Wire[] = []
  let cancelled = false
  let resolveOpen!: (res: Response) => void
  const fetchesBefore = storyFetches
  const close = listen(
    () =>
      new Promise<Response>((resolve) => {
        resolveOpen = resolve
      }),
    (event) => got.push(event),
  )
  close()
  resolveOpen(
    new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true
        },
      }),
    ),
  )
  while (!cancelled) await Promise.resolve()
  assert.deepEqual(got, [])
  assert.equal(registry.get(openStreams), 0)
  assert.equal(storyFetches, fetchesBefore)
})

test("204 leaves openStreams untouched and emits nothing", async () => {
  const got: Wire[] = []
  let opened!: () => void
  const done = new Promise<void>((resolve) => {
    opened = resolve
  })
  const fetchesBefore = storyFetches
  listen(
    async () => {
      opened()
      return new Response(null, { status: 204 })
    },
    (event) => got.push(event),
  )
  await done
  await Promise.resolve()
  assert.deepEqual(got, [])
  assert.equal(registry.get(openStreams), 0)
  assert.equal(storyFetches, fetchesBefore)
})

test("Mid-stream invalid JSON on an open stream cancels the upstream body and reports the parse error", async () => {
  const got: Wire[] = []
  let cancelCalls = 0
  let ended!: () => void
  const done = new Promise<void>((resolve) => {
    ended = resolve
  })
  const fetchesBefore = storyFetches
  listen(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode('event: attach\r\ndata: {"phase":null,"draft":null}\r\n\r\ndata: {bad-json\n\n'))
          },
          cancel() {
            cancelCalls++
          },
        }),
      ),
    (event) => {
      got.push(event)
      if (event.kind === "streamEnd") ended()
    },
  )
  await done
  assert.equal(cancelCalls, 1)
  assert.equal(got[0]?.kind, "attach")
  assert.equal(got[1]?.kind, "error")
  assert.equal(got[2]?.kind, "streamEnd")
  assert.equal(registry.get(openStreams), 0)
  assert.equal(storyFetches, fetchesBefore)
})

// A caller that hears a lost stream (`Ends`, #226): the transport failing is `lost`, told whether any event came; it
// is never an `error`. What the server sent or answered, and what the decoder made of its bytes, stay `error`s.
test("A caller that hears a lost stream (`Ends`, #226): the transport failing is `lost`", async () => {
  type Heard = { got: Wire[]; lost: boolean[]; idle: number }
  const run = async (open: () => Promise<Response>): Promise<Heard> => {
    const h: Heard = { got: [], lost: [], idle: 0 }
    let done!: () => void
    const over = new Promise<void>((resolve) => (done = resolve))
    listen(
      open,
      (event) => {
        h.got.push(event)
        if (event.kind === "streamEnd" || event.kind === "error") done()
      },
      { lost: (heard) => (h.lost.push(heard), done()), idle: () => (h.idle++, done()) },
    )
    await over
    for (let i = 0; i < 5; i++) await Promise.resolve()
    return h
  }
  const breaking = (first?: string) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          if (first) c.enqueue(encoder.encode(first))
        },
        pull(c) {
          return Promise.resolve().then(() => c.error(new TypeError("network connection was lost")))
        },
      }),
    )
  // An interrupted stream stays active until the caller reconciles it.
  let h = await run(async () => breaking('event: stage\ndata: {"kind":"stage","phase":"narrate"}\n\n'))
  assert.deepEqual(h.lost, [true])
  assert.deepEqual(
    h.got.map((e) => e.kind),
    ["stage"],
  )
  // it breaks before any: lost, not heard
  h = await run(async () => breaking())
  assert.deepEqual([h.lost, h.got.map((e) => e.kind)], [[false], []])
  // the request gets no answer at all: lost, not heard, nothing emitted
  h = await run(() => Promise.reject(new TypeError("Load failed")))
  assert.deepEqual([h.lost, h.got], [[false], []])
  // the server's own error event, and a refusal it answered: errors as ever
  h = await run(async () => new Response(encoder.encode('event: error\ndata: {"message":"model said no"}\n\n')))
  assert.deepEqual([h.lost, h.got.map((e) => e.kind)], [[], ["error", "streamEnd"]])
  h = await run(async () => Response.json({ message: "busy", code: "busy" }, { status: 409 }))
  assert.deepEqual(h.lost, [])
  assert.equal(h.got[0]?.kind === "error" && h.got[0].code, "busy")
  // bytes the decoder cannot read: an error, not a lost connection
  h = await run(async () => new Response(encoder.encode("data: {bad-json\n\n")))
  assert.deepEqual([h.lost, h.got[0]?.kind], [[], "error"])
  // a 204: idle
  h = await run(async () => new Response(null, { status: 204 }))
  assert.deepEqual([h.idle, h.lost, h.got], [1, [], []])
  // the bytes stop mid-frame: the transport's failure, lost, not the decoder's "incomplete event stream"
  h = await run(
    async () => new Response(encoder.encode('event: stage\ndata: {"kind":"stage","phase":"narrate"}\n\ndata: {"ki')),
  )
  assert.deepEqual([h.lost, h.got.map((e) => e.kind)], [[true], ["stage"]])
  // a clean end while the turn is open (a suspended web view, a proxy's timeout): lost, whether or not it had begun
  const sse = (...es: object[]) =>
    new Response(encoder.encode(es.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")))
  h = await run(async () => sse({ kind: "stage", phase: "narrate" }))
  assert.deepEqual([h.lost, h.got.map((e) => e.kind)], [[true], ["stage"]])
  h = await run(async () => sse())
  assert.deepEqual([h.lost, h.got.map((e) => e.kind)], [[false], []])
  // a node that lands with its record still to run is the same turn: an end there is lost too
  const pending = { id: 1, parent: 0 }
  h = await run(async () => sse({ kind: "change", revision: "r.1", node: pending, head: 1 }))
  assert.deepEqual(h.lost, [true])
  // Both an immediately committed node and a later commit can still have theater calls in flight.
  const commit = {
    kind: "change",
    revision: "r.1",
    node: { ...pending, stages: { record: { status: "committed" } } },
    head: 1,
  }
  for (const prior of [[], [{ kind: "change", revision: "r.1", node: pending, head: 1 }]]) {
    h = await run(async () => sse(...prior, commit))
    assert.deepEqual(h.lost, [true])
  }
  h = await run(async () => new Response(`data: ${JSON.stringify(commit)}\n\n${TURN_END_FRAME}`))
  assert.deepEqual([h.lost, h.got.map((e) => e.kind)], [[], ["change", "streamEnd"]])
  h = await run(async () => new Response(TURN_END_FRAME))
  assert.deepEqual([h.lost, h.got], [[], [{ kind: "streamEnd" }]])
  h = await run(async () => sse({ kind: "stage", phase: "record" }, { kind: "error", message: "no" }))
  assert.deepEqual(h.lost, [])
  assert.equal(registry.get(openStreams), 0)
  // closed by this client mid-turn: neither lost nor an error, nothing emitted after
  const got: Wire[] = []
  const lostHeard: boolean[] = []
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const close = listen(
    async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })),
    (e) => got.push(e),
    { lost: (heard) => lostHeard.push(heard) },
  )
  while (!controller) await Promise.resolve()
  controller.enqueue(encoder.encode('data: {"kind":"stage","phase":"narrate"}\n\n'))
  while (!got.length) await Promise.resolve()
  close() // the stream cancelled under the reader, as a story switch does
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.deepEqual([lostHeard, got.map((e) => e.kind)], [[], ["stage"]])
  assert.equal(registry.get(openStreams), 0)
})

// A preview waits for the writes already on their way (an editor left with Back saves as it goes, #219): a template,
// a persona, a pack, a role and a story's pack each held open; the preview is sent once every one has answered,
// a refused one included
test("A preview waits for the writes already on their way (an editor left with Back saves as it goes, #219)", async () => {
  const held = new Map<string, { resolve: (r: Response) => void }>()
  const order: string[] = []
  nextStream = (url, init) => {
    const path = `${init?.method ?? "GET"} ${url}`
    order.push(path)
    if (url === "/api/preview") return Response.json({ facet: "hat" })
    const gate = Promise.withResolvers<Response>()
    held.set(path, gate)
    return gate.promise
  }
  registry.set(agents, rolesOn())
  const writes = [
    putHat({ id: HatId.make("h"), name: "Hat" }),
    putPersona(PersonaId.make("p"), (p) => p),
    putPack(PackId.make("k"), (p) => p),
    putAgent(NARRATOR, withHat("narrate", HatId.make("h"))),
    pickStoryPack(StoryId.make(1), null),
  ].map((w) => w.catch(() => {}))
  const preview = fetchPreview({ facet: "hat" })
  let sent = false
  void preview.then(() => (sent = true))
  for (let i = 0; i < 20; i++) await Promise.resolve()
  assert.equal(order.includes("POST /api/preview"), false)
  assert.equal(held.size, 5)
  const answer: Record<string, unknown> = {
    "PATCH /api/stories/1": { story: { id: 1 } },
    [`PUT /api/agents/${encodeURIComponent(NARRATOR)}`]: { agents: [], receipts: [] },
  }
  for (const [path, gate] of held) {
    for (let i = 0; i < 5; i++) await Promise.resolve()
    assert.equal(order.includes("POST /api/preview"), false, `the preview went out before ${path} answered`)
    if (path === "PUT /api/hats/h") gate.resolve(Response.json({ message: "refused" }, { status: 500 }))
    else gate.resolve(Response.json(answer[path] ?? []))
  }
  await Promise.all(writes)
  assert.deepEqual(await preview, { facet: "hat" })
  assert.ok(sent)
  assert.equal(order.at(-1), "POST /api/preview")
  nextStream = undefined
})

test("a role's edits go one after another, each on what the last one left; one changing nothing is not sent", async () => {
  const host = rolesHost()
  const sent: string[] = []
  nextStream = (url, init) => {
    sent.push(`${init?.method ?? "GET"} ${url}`)
    return host.answer(init?.method ?? "GET", url.replace("/api", ""), init?.body as string)!
  }
  registry.set(agents, host.list())
  await putAgent(NARRATOR, (role) => role.delta)
  await putAgent(NARRATOR, withHat("narrate", undefined))
  assert.deepEqual(sent, [])
  const model = { provider: ProviderId.make("p"), model: ModelId.make("m") }
  await Promise.all([
    putAgent(NARRATOR, withHat("narrate", HatId.make("h"))),
    putAgent(NARRATOR, withModel("polish", model)),
  ])
  assert.deepEqual(
    host.puts.map((p) => p.delta),
    [{ works: { narrate: { hat: "h" } } }, { works: { narrate: { hat: "h" }, polish: { model } } }],
  )
  const keeper = registry.get(agents).find((r) => r.definition.id === WORLDKEEPER)!
  assert.deepEqual(keeper.delta, {}, "no other role moves with it")
  nextStream = undefined
})

test("the recent transcript's ceiling is written under the revision it was read at, and not when it stands", async () => {
  const sent: unknown[] = []
  nextStream = (_url, init) => {
    const body = JSON.parse(init?.body as string) as { budget: { ceiling: number | null } }
    sent.push(body)
    return Response.json({ ...body.budget, from: "install" })
  }
  registry.set(budget, { ceiling: 64_000, from: "app" } as never)
  await putBudget(64_000)
  assert.deepEqual(sent, [])
  await Promise.all([putBudget(32_000), putBudget(null)])
  assert.deepEqual(sent, [
    { budget: { ceiling: 32_000 }, rev: revisionHash({}) },
    { budget: { ceiling: null }, rev: revisionHash({ ceiling: 32_000 }) },
  ])
  assert.equal(registry.get(budget)?.ceiling, null)
  nextStream = undefined
})

test("Return from Writing while a card output switch is still saving", async () => {
  const held = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const order: string[] = []
  nextStream = (url) => {
    if (url.endsWith("/toggle")) {
      started.resolve()
      return held.promise
    }
    if (url === "/api/preview") order.push("preview")
    return Response.json([])
  }
  const write = toggleAsset("cards", "island", "products", "notes", false)
  await started.promise
  const read = fetchPreview({ facet: "card", cardId: CardId.make("island") })
  await Bun.sleep(0)
  order.push("saved")
  held.resolve(Response.json({ ok: true }))
  await Promise.all([read, write])
  assert.deepEqual(order, ["saved", "preview"])
  nextStream = undefined
})

// A story's metadata writes go out one after another: the row answered last is the row of the last write, whatever
// order the answers come back in, and a preview waits for a persona pick still on its way.
const storyRow = { id: StoryId.make(7), card: "island", title: null, starred: false, pack: null, persona: null }
const listed = (row: object) =>
  registry.set(stories, {
    current: StoryId.make(7),
    stories: [{ updated: 0, turns: 0, last: null, busy: null, ...storyRow, ...row } as never],
  })
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test("two patches of one story answered newest first end on the later write's row", async () => {
  listed({})
  let server = { ...storyRow }
  const inFlight: { row: object; gate: ReturnType<typeof Promise.withResolvers<Response>> }[] = []
  nextStream = (url, init) => {
    assert.deepEqual([init?.method, url], ["PATCH", "/api/stories/7"])
    server = { ...server, ...(JSON.parse(init!.body as string) as object) } // applied as it arrives
    const gate = Promise.withResolvers<Response>()
    inFlight.push({ row: { ...server }, gate })
    return gate.promise
  }
  const both = Promise.all([
    pickStoryPersona(StoryId.make(7), PersonaId.make("monk")),
    nameStory(StoryId.make(7), "渡口"),
  ])
  await flush()
  while (inFlight.length) {
    for (const { row, gate } of inFlight.splice(0).reverse()) {
      gate.resolve(Response.json({ story: { updated: 0, turns: 0, last: null, ...row } }))
      await flush()
    }
    await flush()
  }
  await both
  const row = registry.get(stories)!.stories[0]
  assert.deepEqual([row.persona, row.title], ["monk", "渡口"])
  nextStream = undefined
})

test("a preview is not sent while a story's persona pick is on its way", async () => {
  listed({})
  const held = Promise.withResolvers<Response>()
  const order: string[] = []
  nextStream = (url) => {
    if (url === "/api/preview") {
      order.push("preview")
      return Response.json({ facet: "story" })
    }
    return held.promise
  }
  const write = pickStoryPersona(StoryId.make(7), PersonaId.make("monk"))
  const read = fetchPreview({ facet: "story", storyId: StoryId.make(7) })
  await flush()
  assert.equal(order.length, 0)
  order.push("picked")
  held.resolve(Response.json({ story: { ...storyRow, persona: "monk", updated: 0, turns: 0, last: null } }))
  await Promise.all([write, read])
  assert.deepEqual(order, ["picked", "preview"])
  nextStream = undefined
})

test("wholeCard waits for an in-flight saveCard before reading the card back", async () => {
  const held = Promise.withResolvers<Response>()
  const order: string[] = []
  nextStream = (url, init) => {
    if (init?.method === "PUT" && url === "/api/cards/ferry/whole") return held.promise
    if (url === "/api/cards/ferry/whole") {
      order.push("read")
      return Response.json({ card: { id: "ferry", title: "夜渡" }, rev: "r2" })
    }
    throw new Error(`unexpected ${init?.method ?? "GET"} ${url}`)
  }
  const write = saveCard({ id: CardId.make("ferry"), title: "夜渡" } as never, "r1")
  const read = wholeCard("ferry")
  await flush()
  assert.equal(order.length, 0)
  order.push("saved")
  held.resolve(Response.json({ cards: [], rev: "r2" }))
  const [rev, whole] = await Promise.all([write, read])
  assert.deepEqual([rev, whole.rev, order], ["r2", "r2", ["saved", "read"]])
  nextStream = undefined
})
