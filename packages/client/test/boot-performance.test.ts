// Regression tests for split route-aware boot, parallelized tab show, deduplicated Settings reads,
// overlapped lazy chunk preloading, and immediate secondary navigation after a Home cold start.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "../src/atom.ts"
import { agents, cards, hats, locals, nameTable, packs, personas, providers, secrets, stories } from "../src/library.ts"
import { externalMcp } from "../src/external-mcp.ts"
import { activeOf, isHome, tabs } from "../src/tab-state.ts"
import { chunks } from "../src/page-chunks.ts"
import { boot, hydrateDeferred, open, pageCode, reached } from "../src/pages.ts"
import { load, scroll } from "../src/tabs.ts"
import { timelineNode } from "./fixtures.ts"

const storage = new Map<string, string>()
;(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
  key: () => null,
  get length() {
    return storage.size
  },
}

const origGetEntries = performance.getEntriesByType.bind(performance)
let navType: "navigate" | "reload" = "navigate"
performance.getEntriesByType = (type: string) =>
  type === "navigation"
    ? ([{ type: navType } as PerformanceNavigationTiming] as PerformanceEntryList)
    : origGetEntries(type)

const asked: string[] = []
const gates = new Map<string, { started: () => void; wait: Promise<void> }>()
const hold = (path: string) => {
  let started!: () => void
  let release!: () => void
  const seen = new Promise<void>((r) => {
    started = r
  })
  const wait = new Promise<void>((r) => {
    release = r
  })
  gates.set(path, { started, wait })
  return { seen, release }
}

const storyRows = [{ id: StoryId.make(1), card: CardId.make("c1"), busy: null, title: "Story 1" }]
const cardRows = [{ id: CardId.make("c1"), title: "Card 1", origin: { via: "file" } }]
const chatList = [{ id: StoryId.make(10), title: "Chat 10", busy: false, turns: 1, settings: {} }]

globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = String(url)
  const key = `${init?.method ?? "GET"} ${path}`
  asked.push(key)
  const gate = gates.get(path)
  if (gate) {
    gates.delete(path)
    gate.started()
    await gate.wait
  }
  if (path === "/api/turn") return new Response(null, { status: 204 })
  if (path === "/api/stories") return Response.json({ current: null, stories: storyRows })
  if (path.startsWith("/api/stories/")) return Response.json({ current: 1, stories: storyRows })
  if (path === "/api/cards") return Response.json(cardRows)
  if (path === "/api/cards/c1" || path === "/api/card")
    return Response.json({
      id: "c1",
      origin: { via: "file" },
      input: "act",
      greetings: [],
      local: { id: "local", name: "c1", card: "c1" },
    })
  if (path === "/api/nodes") return Response.json({ nodes: [timelineNode(1, null, "hi", "there")], head: 1 })
  if (path === "/api/chats") return Response.json(chatList)
  if (path === "/api/chats/10")
    return Response.json({ chat: chatList[0], nodes: [], head: null, revision: "r1", inherited: null })
  if (path === "/api/locals") return Response.json({ c1: { id: "local", name: "c1", card: "c1", tags: ["t1"] } })
  if (path === "/api/personas") return Response.json([{ id: "p1", name: "Hero", text: "" }])
  if (path === "/api/appearance") return Response.json({})
  if (path === "/api/packs") return Response.json([{ id: "pk1", name: "Pack 1" }])
  if (path === "/api/agents") return Response.json([{ id: "narrate", name: "Narrator" }])
  if (path === "/api/providers") return Response.json([{ id: "pr1", name: "Prov 1", enabled: true }])
  if (path === "/api/hats") return Response.json([{ id: "h1", name: "Hat 1" }])
  if (path === "/api/models/names") return Response.json({ version: "v1", names: {} })
  if (path === "/api/secrets") return Response.json([{ id: "s1", name: "Key", hint: "sk-..." }])
  if (path === "/api/budget") return Response.json({ maxTokens: 4096 })
  if (path === "/api/decision") return Response.json({ providers: [], active: null })
  if (path === "/api/network/proxy") return Response.json(null)
  if (path === "/api/depots") return Response.json([])
  if (path === "/api/external-mcp") return Response.json({ servers: [] })
  return Response.json([])
}) as typeof fetch

const count = (req: string) => asked.filter((r) => r === req).length

test("Home cold start issues only 3 critical requests in 1 RTT stage and defers secondary endpoints", async () => {
  navType = "navigate"
  storage.set("tabs", JSON.stringify({ tabs: [{ story: 1, card: "c1", page: "reader", under: [] }], active: 0 }))
  asked.length = 0

  // Gate all 3 critical endpoints simultaneously to prove they issue in parallel (1 RTT stage).
  const gStories = hold("/api/stories")
  const gCards = hold("/api/cards")
  const gChats = hold("/api/chats")

  const booting = boot()
  await Promise.all([gStories.seen, gCards.seen, gChats.seen])
  gStories.release()
  gCards.release()
  gChats.release()
  await booting

  assert.equal(isHome(activeOf(registry.get(tabs))), true)
  assert.deepEqual([...asked].sort(), ["GET /api/cards", "GET /api/chats", "GET /api/stories"])

  // Deferred hydration loads the 8 secondary slices after first paint without re-fetching cards.
  await hydrateDeferred()
  assert.equal(count("GET /api/cards"), 1)
  for (const deferred of [
    "GET /api/locals",
    "GET /api/personas",
    "GET /api/appearance",
    "GET /api/packs",
    "GET /api/agents",
    "GET /api/providers",
    "GET /api/hats",
    "GET /api/models/names",
  ]) {
    assert.equal(count(deferred), 1, `expected deferred ${deferred} once`)
  }
})

test("Reader reload runs reading.activate, activateChat, and lazy chunk preload concurrently in 2 RTT stages", async () => {
  navType = "reload"
  storage.set(
    "tabs",
    JSON.stringify({
      tabs: [{ story: 1, card: "c1", beside: 10, page: "manuscript", under: ["reader"] }],
      active: 0,
    }),
  )
  asked.length = 0

  const events: string[] = []
  const chunkGate = Promise.withResolvers<void>()
  const origManuscript = chunks.manuscript
  const origChat = chunks.chat
  chunks.manuscript = {
    preload: () => {
      events.push("chunk:manuscript:start")
      return chunkGate.promise.then(() => void events.push("chunk:manuscript:done"))
    },
  }
  chunks.chat = {
    preload: () => {
      events.push("chunk:chat:start")
      return Promise.resolve()
    },
  }

  // Gate Stage 2 story + chat fetches simultaneously to prove concurrency AND chunk overlap.
  const gStory = hold("/api/stories/1")
  const gChat = hold("/api/chats/10")

  const booting = boot()
  await Promise.all([gStory.seen, gChat.seen])
  // Lazy chunk preload must already have started BEFORE Stage 2 data resolves.
  assert.ok(
    events.includes("chunk:manuscript:start"),
    `expected overlapped manuscript preload, got: ${events.join(", ")}`,
  )
  assert.ok(events.includes("chunk:chat:start"), `expected overlapped chat preload, got: ${events.join(", ")}`)

  gStory.release()
  gChat.release()
  chunkGate.resolve()
  await booting

  chunks.manuscript = origManuscript
  chunks.chat = origChat

  assert.equal(activeOf(registry.get(tabs)).story, 1)
  assert.equal(activeOf(registry.get(tabs)).page, "manuscript")
  // Secondary slices not needed by the reader/sidebar were not fetched during boot.
  assert.equal(count("GET /api/providers"), 0)
  assert.equal(count("GET /api/agents"), 0)
  assert.equal(count("GET /api/packs"), 0)
})

test("Settings reload fetches each of the 6 shared endpoints at most once across boot, show, and hydrateDeferred", async () => {
  navType = "reload"
  storage.set(
    "tabs",
    JSON.stringify({ tabs: [{ story: null, card: null, page: "settings", under: ["home"] }], active: 0 }),
  )
  asked.length = 0

  let settingsPreloadStarted = false
  const origSettings = chunks.settings
  chunks.settings = {
    preload: async () => {
      settingsPreloadStarted = true
    },
  }

  await boot()
  await hydrateDeferred()
  chunks.settings = origSettings

  assert.equal(activeOf(registry.get(tabs)).page, "settings")
  assert.equal(settingsPreloadStarted, true)

  for (const shared of [
    "GET /api/providers",
    "GET /api/agents",
    "GET /api/hats",
    "GET /api/packs",
    "GET /api/cards",
    "GET /api/locals",
  ]) {
    assert.equal(count(shared), 1, `expected ${shared} at most once on Settings reload, got ${count(shared)}`)
  }
  for (const settingsOnly of [
    "GET /api/secrets",
    "GET /api/budget",
    "GET /api/decision",
    "GET /api/network/proxy",
    "GET /api/depots",
    "GET /api/external-mcp",
  ]) {
    assert.equal(count(settingsOnly), 1, `expected settings-only ${settingsOnly} once`)
  }
})

test("Immediate navigation to Settings, Workshop, Inspect, and Manuscript after Home cold start populates all slices without duplicates", async () => {
  navType = "navigate"
  storage.clear()
  registry.set(providers, [])
  registry.set(agents, [])
  registry.set(hats, [])
  registry.set(packs, [])
  registry.set(locals, {})
  registry.set(personas, [])
  registry.set(secrets, [])
  registry.set(nameTable, { version: "", names: {} })
  registry.set(externalMcp, { servers: [] } as never)
  asked.length = 0

  await boot()
  assert.deepEqual([...asked].sort(), ["GET /api/cards", "GET /api/chats", "GET /api/stories"])

  // Overlap background hydration with immediate Settings open: shared slices must not duplicate.
  const gProviders = hold("/api/providers")
  const gPacks = hold("/api/packs")
  const bg = hydrateDeferred()
  await Promise.all([gProviders.seen, gPacks.seen])

  open("settings")
  gProviders.release()
  gPacks.release()
  await bg
  while (registry.get(secrets).length < 1) await Promise.resolve()

  assert.equal(count("GET /api/providers"), 1, "in-flight providers fetch should be reused by Settings")
  assert.equal(count("GET /api/packs"), 1, "in-flight packs fetch should be reused by Settings")
  assert.equal(registry.get(providers).length, 1)
  assert.equal(registry.get(agents).length, 1)
  assert.equal(registry.get(hats).length, 1)
  assert.equal(registry.get(packs).length, 1)
  assert.equal(registry.get(personas).length, 1)
  assert.equal(registry.get(secrets).length, 1)
  assert.ok(registry.get(locals).c1)
  assert.equal(registry.get(cards).length, 1)
  assert.ok(registry.get(stories))

  // Opening Workshop, Manuscript, and Inspect without hydrateDeferred() also populates on demand.
  navType = "navigate"
  registry.set(packs, [])
  registry.set(locals, {})
  registry.set(personas, [])
  asked.length = 0
  await boot()
  open("workshop")
  open("manuscript")
  open({ inspect: 1 as never })
  while (registry.get(packs).length < 1 || registry.get(personas).length < 1 || !registry.get(locals).c1)
    await Promise.resolve()
  assert.equal(registry.get(packs).length, 1)
  assert.equal(registry.get(personas).length, 1)
  assert.ok(registry.get(locals).c1)
  assert.equal(count("GET /api/packs"), 1)
  assert.equal(count("GET /api/personas"), 1)
  assert.equal(count("GET /api/locals"), 1)
})

test("reached() overlaps pageCode.ready() with navigation and preserves scroll restoration order", async () => {
  const restored: number[] = []
  const origSet = scroll.set
  scroll.set = (top: number) => void restored.push(top)

  const order: string[] = []
  const origReady = pageCode.ready
  const gCard = hold("/api/cards/c1")
  pageCode.ready = async () => {
    order.push("pageCode.ready")
  }

  const nav = reached(() =>
    load({
      active: 99,
      list: [{ id: 99, story: null, card: CardId.make("c1"), chat: null, page: "card", under: ["home"], scroll: 240 }],
    }),
  )
  await gCard.seen
  // pageCode.ready() must have been invoked BEFORE /api/cards/c1 resolved.
  assert.ok(order.includes("pageCode.ready"), "pageCode.ready() should overlap with tab navigation")
  assert.deepEqual(restored, [], "scroll.set must not run before tab activation completes")
  gCard.release()
  const ok = await nav
  assert.equal(ok, true)
  assert.deepEqual(restored, [240])

  pageCode.ready = origReady
  scroll.set = origSet
})
