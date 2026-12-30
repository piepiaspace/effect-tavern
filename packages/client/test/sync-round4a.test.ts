// Structural regression tests for Round 4A client end-of-turn incremental sync,
// authoritative fallback, reconnect revision dedup, and parallel story activation.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatRow, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { Revision } from "@effect-tavern/runtime/src/revision.ts"
import { TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import { registry } from "../src/atom.ts"
import { card } from "../src/card-view.ts"
import { chatRows } from "../src/chat-rows.ts"
import { held, lost as chatLost, run as runChat } from "../src/chat-state.ts"
import { stories } from "../src/library.ts"
import { createReading } from "../src/reading.ts"
import { apply } from "../src/story-events.ts"
import { tabs } from "../src/tab-state.ts"
import { createTurn } from "../src/turn.ts"
import { log, revision as storyRevision, runPlan } from "../src/turn-state.ts"
import { listen, type Ends } from "../src/wire.ts"
import { makeCardView, timelineNode } from "./fixtures.ts"

const encoder = new TextEncoder()
const sseBytes = (frames: readonly [string, unknown][], end = true) =>
  encoder.encode(
    frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("") +
      (end ? TURN_END_FRAME : ""),
  )

const makeChatTurn = (id: number, parent: number | null, status: ChatTurn["status"] = "generated"): ChatTurn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text: `turn ${id}` },
  status,
  steps: status === "generated" ? [{ parts: [{ type: "text", text: `reply ${id}` }] }] : [],
})

const makeChatRow = (id: number, updated: number, turns: number, busy = false): ChatRow => ({
  kind: "chat",
  id: StoryId.make(id),
  card: null,
  title: null,
  starred: false,
  settings: {},
  updated,
  turns,
  last: { text: `turn ${turns}` },
  first: { text: "turn 0" },
  incident: null,
  busy,
})

const makeStoryRow = (id: number, cardId: string, updated: number, turns: number): StoryRow => ({
  kind: "story",
  id: StoryId.make(id),
  card: CardId.make(cardId),
  title: null,
  starred: false,
  pack: null,
  persona: null,
  policy: null,
  updated,
  mediaAgents: null,
  turns,
  last: { text: `act ${turns}` },
  busy: null,
  contentRevision: 0,
})

test("normal chat turn completion patches chatRows & held in place with 0 GET /chats and 0 GET /chats/:id refetches", async () => {
  const convId = StoryId.make(10)
  const otherId = StoryId.make(11)
  const n0 = makeChatTurn(0, null)
  const n1Pending = makeChatTurn(1, 0, "pending")
  const n1Done = makeChatTurn(1, 0, "generated")
  const syncedRow = makeChatRow(10, 500, 2, false)

  registry.set(chatRows, [makeChatRow(11, 200, 1, false), makeChatRow(10, 100, 1, false)])
  registry.set(held, {
    id: convId,
    log: L.of({ nodes: [n0], head: n0.id }),
    revision: Revision.make("e.1"),
    settings: {},
    inherited: null,
  })

  let listFetches = 0
  let getFetches = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes("/commands")) {
      return new Response(
        sseBytes([
          ["run", { kind: "run", runId: "r1" }],
          ["change", { kind: "change", node: n1Pending, head: n1Pending.id, revision: Revision.make("e.2") }],
          ["change", { kind: "change", node: n1Done, head: n1Done.id, revision: Revision.make("e.3") }],
          [
            "synced",
            {
              kind: "synced",
              chat: syncedRow,
              revision: Revision.make("e.3"),
              inherited: { model: { provider: "p", model: "m" } },
            },
          ],
        ]),
      )
    }
    if (url === "/api/chats") {
      listFetches++
      return Response.json([])
    }
    if (url === `/api/chats/${convId}`) {
      getFetches++
      return Response.json({})
    }
    return Response.json([])
  }) as typeof fetch

  try {
    await runChat({ kind: "send", input: { text: "turn 1" } })
    assert.equal(listFetches, 0, "normal chat completion must perform 0 GET /chats refetches")
    assert.equal(getFetches, 0, "normal chat completion must perform 0 GET /chats/:id refetches")
    // Row moved to top (updated 500 > 200) and inherited populated in place
    assert.deepEqual(
      registry.get(chatRows).map((r) => [r.id, r.turns, r.busy]),
      [
        [convId, 2, false],
        [otherId, 1, false],
      ],
    )
    assert.deepEqual(registry.get(held)?.inherited, { model: { provider: "p", model: "m" } })
    assert.equal(registry.get(held)?.log.head, n1Done.id)
  } finally {
    globalThis.fetch = origFetch
    registry.set(held, null)
    registry.set(chatRows, [])
  }
})

test("chat revision mismatch or missing synced frame falls back to authoritative GET /chats/:id + GET /chats", async () => {
  const convId = StoryId.make(12)
  const n0 = makeChatTurn(0, null)
  const n1Done = makeChatTurn(1, 0, "generated")
  const serverRow = makeChatRow(12, 900, 2, false)

  for (const mode of ["mismatch", "missing-sync"] as const) {
    registry.set(chatRows, [makeChatRow(12, 100, 1, false)])
    registry.set(held, {
      id: convId,
      log: L.of({ nodes: [n0], head: n0.id }),
      revision: Revision.make("e.1"),
      settings: {},
      inherited: null,
    })
    let listFetches = 0
    let getFetches = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.includes("/commands")) {
        const frames: [string, unknown][] = [
          ["run", { kind: "run", runId: "r2" }],
          ["change", { kind: "change", node: n1Done, head: n1Done.id, revision: Revision.make("e.2") }],
        ]
        if (mode === "mismatch") {
          frames.push(["synced", { kind: "synced", chat: serverRow, revision: Revision.make("e.99") }])
        }
        return new Response(sseBytes(frames))
      }
      if (url === "/api/chats") {
        listFetches++
        return Response.json([serverRow])
      }
      if (url === `/api/chats/${convId}`) {
        getFetches++
        return Response.json({
          chat: serverRow,
          nodes: [n0, n1Done],
          head: n1Done.id,
          next: NodeId.make(2),
          revision: Revision.make("e.99"),
          settings: {},
          inherited: { model: null },
        })
      }
      return Response.json([])
    }) as typeof fetch

    try {
      await runChat({ kind: "send", input: { text: "turn 1" } })
      assert.equal(listFetches, 1, `${mode}: must fall back to GET /chats`)
      assert.equal(getFetches, 1, `${mode}: must fall back to GET /chats/:id`)
      assert.equal(registry.get(held)?.revision, Revision.make("e.99"))
    } finally {
      globalThis.fetch = origFetch
      registry.set(held, null)
      registry.set(chatRows, [])
      registry.set(chatLost, false)
    }
  }
})

test("normal story turn completion patches story row & card plan/window in place with 0 GET /stories and 0 GET /card", async () => {
  const storyId = StoryId.make(21)
  const otherId = StoryId.make(22)
  const cardId = CardId.make("c-sync")
  const initialCard = makeCardView({ id: cardId })
  const n0 = timelineNode(0, null, "root")
  const n1 = timelineNode(1, 0, "hello", "act 1")
  const nextPlan = { ...initialCard.plan!, notes: "updated" } as unknown as NonNullable<typeof initialCard.plan>
  const syncedStory = makeStoryRow(21, cardId, 999, 1)

  registry.set(stories, {
    current: storyId,
    stories: [makeStoryRow(22, cardId, 500, 2), makeStoryRow(21, cardId, 100, 0)],
  })
  registry.set(card, initialCard)
  registry.set(log, L.of({ nodes: [n0], head: n0.id }))
  registry.set(storyRevision, Revision.make("s.0"))
  registry.set(tabs, {
    active: 1,
    list: [{ id: 1, page: "reader", story: storyId, card: cardId, chat: null, under: [] }],
  })

  let storyFetches = 0
  let cardFetches = 0
  let nodeFetches = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url === "/api/stories") {
      storyFetches++
      return Response.json(registry.get(stories))
    }
    if (url === "/api/card") {
      cardFetches++
      return Response.json(initialCard)
    }
    if (url === "/api/nodes") {
      nodeFetches++
      return Response.json({ nodes: [n0, n1], head: n1.id, revision: "s.1", empty: {} })
    }
    return Response.json({})
  }) as typeof fetch

  try {
    let finished!: () => void
    const done = new Promise<void>((r) => (finished = r))
    listen(
      async () =>
        new Response(
          sseBytes([
            ["run", { kind: "run", runId: "sr-1" }],
            ["change", { kind: "change", node: n1, head: n1.id, revision: Revision.make("s.1") }],
            [
              "synced",
              {
                kind: "synced",
                story: syncedStory,
                revision: Revision.make("s.1"),
                plan: nextPlan,
              },
            ],
          ]),
        ),
      apply,
      { done: finished },
    )
    await done
    for (let i = 0; i < 10; i++) await Promise.resolve()

    assert.equal(storyFetches, 0, "normal story completion must perform 0 GET /stories refetches")
    assert.equal(cardFetches, 0, "normal story completion must perform 0 GET /card refetches")
    assert.equal(nodeFetches, 0, "normal story completion must perform 0 GET /nodes refetches")
    assert.deepEqual(
      registry.get(stories)?.stories.map((s) => [s.id, s.turns]),
      [
        [storyId, 1],
        [otherId, 2],
      ],
    )
    assert.deepEqual(registry.get(card)?.plan, nextPlan)
    assert.equal(registry.get(card)?.revision, Revision.make("s.1"))
    assert.equal(registry.get(runPlan), null)

    // Revision mismatch in synced triggers authoritative fallback (GET /nodes + GET /card)
    let mismatchDone!: () => void
    const mismatchPromise = new Promise<void>((r) => (mismatchDone = r))
    listen(
      async () =>
        new Response(
          sseBytes([
            ["run", { kind: "run", runId: "sr-2" }],
            [
              "synced",
              {
                kind: "synced",
                story: syncedStory,
                revision: Revision.make("s.99"),
                plan: nextPlan,
              },
            ],
          ]),
        ),
      apply,
      { done: mismatchDone },
    )
    await mismatchPromise
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(nodeFetches, 1, "revision mismatch must trigger authoritative GET /nodes")
    assert.equal(cardFetches, 1, "revision mismatch must trigger authoritative GET /card")
  } finally {
    globalThis.fetch = origFetch
  }
})

test("turn.ts reconnect() skips redundant second GET /nodes when 204 idle carries matching revision", async () => {
  const n0 = timelineNode(0, null, "root")
  const n1 = timelineNode(1, 0, "landed", "go")
  let serverLog = L.of({ nodes: [n0], head: n0.id })
  let serverRev = Revision.make("r.0")
  let reads = 0
  let attachEnds: Ends | undefined
  let sendEnds: Ends | undefined

  registry.set(card, makeCardView())
  registry.set(log, serverLog)
  registry.set(storyRevision, serverRev)

  const turn = createTurn({
    send: (_a, ends) => {
      sendEnds = ends
      return () => {}
    },
    attach: (ends) => {
      attachEnds = ends
      return () => {}
    },
    stop: async () => null,
    nodes: async () => {
      reads++
      registry.set(log, serverLog)
      registry.set(storyRevision, serverRev)
    },
    whenActive: (go) => {
      go()
      return () => {}
    },
  })

  try {
    // Turn finishes during disconnect BEFORE reconnect's first nodes() read:
    turn.perform({ kind: "advance", input: { text: "go" } }).catch(() => {})
    serverLog = L.apply(serverLog, { node: n1, head: n1.id })
    serverRev = Revision.make("r.1")
    sendEnds!.lost?.(true)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(reads, 1)

    // GET /turn returns 204 with matching revision -> NO redundant second nodes() read!
    attachEnds!.idle?.(serverRev)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(reads, 1, "matching 204 revision must skip second GET /nodes")
    assert.equal(registry.get(log).head, n1.id)

    // Turn finishes BETWEEN first nodes() read and 204 idle -> revision differs -> MUST fetch second nodes()!
    const n2 = timelineNode(2, 1, "second", "go2")
    turn.perform({ kind: "advance", input: { text: "go2" } }).catch(() => {})
    sendEnds!.lost?.(true)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(reads, 2)
    serverLog = L.apply(serverLog, { node: n2, head: n2.id })
    serverRev = Revision.make("r.2")
    attachEnds!.idle?.(serverRev)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(reads, 3, "mismatched 204 revision must re-read GET /nodes")
    assert.equal(registry.get(log).head, n2.id)
  } finally {
    turn.abandon()
  }
})

test("reading.ts activate() fires openStory, readNodes, and readCard concurrently without serial blocking", async () => {
  const started: string[] = []
  const openGate = Promise.withResolvers<void>()
  const r = createReading({
    openStory: async (id) => {
      started.push("open")
      await openGate.promise
      return { current: id, stories: [] }
    },
    readNodes: async () => {
      started.push("nodes")
      return () => {}
    },
    readCard: async () => {
      started.push("card")
      return () => {}
    },
    attach: () => {},
    abandon: () => {},
  })

  const activation = r.activate(StoryId.make(501))
  for (let i = 0; i < 4; i++) await Promise.resolve()
  assert.deepEqual(
    started,
    ["open", "nodes", "card"],
    "readNodes and readCard must start immediately without waiting for openStory to resolve",
  )
  openGate.resolve()
  await activation
  r.deactivate()
})
