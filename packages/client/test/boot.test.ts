import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "../src/atom.ts"
import { bootState, dismissBootBanner, INITIAL_BOOT_STATE, setBootState } from "../src/boot-state.ts"
import { cards, stories } from "../src/library.ts"
import { boot, retryBoot } from "../src/pages.ts"
import { reading } from "../src/reading.ts"
import { tabs } from "../src/tab-state.ts"
import { makeStoryRow } from "./fixtures.ts"

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })

const storage = new Map<string, string>()
if (typeof globalThis.localStorage === "undefined") {
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return storage.size
    },
    clear: () => storage.clear(),
    getItem: (key: string) => storage.get(key) ?? null,
    key: (index: number) => [...storage.keys()][index] ?? null,
    removeItem: (key: string) => {
      storage.delete(key)
    },
    setItem: (key: string, value: string) => {
      storage.set(key, String(value))
    },
  }
}

const resetClient = () => {
  setBootState(INITIAL_BOOT_STATE)
  registry.set(cards, [])
  registry.set(stories, null)
  registry.set(tabs, { list: [{ id: 0, story: null, card: null, chat: null, page: "home", under: [] }], active: 0 })
  reading.deactivate()
  localStorage.clear()
}

interface MockServerOptions {
  fail?: ReadonlySet<string>
  cards?: readonly unknown[]
  stories?: readonly unknown[]
  hold?: Map<string, Promise<void>>
}

const installMockFetch = (opts: MockServerOptions = {}) => {
  const asked: string[] = []
  const prev = globalThis.fetch
  const fail = opts.fail ?? new Set<string>()
  const hold = opts.hold ?? new Map<string, Promise<void>>()
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url
    const path = raw.replace(/^.*\/api/, "/api")
    asked.push(path)
    const gate = hold.get(path)
    if (gate) await gate
    if (fail.has(path)) return new Response("unavailable", { status: 503 })
    switch (path) {
      case "/api/stories":
        return json({ current: null, stories: opts.stories ?? [] })
      case "/api/cards":
        return json(opts.cards ?? [])
      case "/api/locals":
        return json({})
      case "/api/appearance":
        return json({})
      case "/api/models/names":
        return json({ version: "", names: {} })
      default:
        return json([])
    }
  }) as unknown as typeof fetch
  return {
    asked,
    restore: () => {
      globalThis.fetch = prev
    },
  }
}

test("core failure in fetchStories records failed state without running restoreDrafts or throwing", async () => {
  resetClient()
  const storyId = StoryId.make(42)
  localStorage.setItem(
    "drafts",
    JSON.stringify([
      [`story/${storyId}`, { composition: { text: "unsent draft" }, revising: null, queued: null }, Date.now()],
    ]),
  )
  const mock = installMockFetch({ fail: new Set(["/api/stories"]) })
  try {
    await boot()
    const state = registry.get(bootState)
    assert.equal(state.status, "failed")
    assert.deepEqual(state.failed, ["stories"])
    assert.equal(state.retrying, false)
    assert.equal(reading.unsent().has(storyId), false, "drafts should not restore when core boot fails")
  } finally {
    mock.restore()
  }
})

test("core failure in fetchCards recovers on retryBoot once server is healthy", async () => {
  resetClient()
  const storyId = StoryId.make(7)
  const cardId = CardId.make("ferry")
  localStorage.setItem(
    "drafts",
    JSON.stringify([
      [`story/${storyId}`, { composition: { text: "kept draft" }, revising: null, queued: null }, Date.now()],
    ]),
  )
  const failing = new Set(["/api/cards"])
  const mock = installMockFetch({
    fail: failing,
    cards: [{ id: cardId, title: "Ferry", origin: { via: "file" } }],
    stories: [makeStoryRow({ id: storyId, card: cardId })],
  })
  try {
    await boot()
    assert.equal(registry.get(bootState).status, "failed")
    assert.deepEqual(registry.get(bootState).failed, ["cards"])
    assert.equal(reading.unsent().has(storyId), false)

    failing.clear()
    await retryBoot()
    const state = registry.get(bootState)
    assert.equal(state.status, "ready")
    assert.deepEqual(state.failed, [])
    assert.equal(state.retrying, false)
    assert.equal(registry.get(cards).length, 1)
    assert.equal(registry.get(stories)?.stories.length, 1)
    assert.equal(reading.unsent().get(storyId)?.composition.text, "kept draft")
  } finally {
    mock.restore()
  }
})

test("secondary failure marks degraded mode, still restores drafts and library, and retries only failed secondary snapshots", async () => {
  resetClient()
  const storyId = StoryId.make(9)
  const cardId = CardId.make("inn")
  localStorage.setItem(
    "drafts",
    JSON.stringify([
      [`story/${storyId}`, { composition: { text: "still works" }, revising: null, queued: null }, Date.now()],
    ]),
  )
  const failing = new Set(["/api/appearance", "/api/models/names"])
  const mock = installMockFetch({
    fail: failing,
    cards: [{ id: cardId, title: "Inn", origin: { via: "file" } }],
    stories: [makeStoryRow({ id: storyId, card: cardId })],
  })
  try {
    await boot()
    const degraded = registry.get(bootState)
    assert.equal(degraded.status, "degraded")
    assert.deepEqual(degraded.failed, ["appearance", "names"])
    assert.equal(degraded.retrying, false)
    assert.equal(registry.get(cards).length, 1)
    assert.equal(registry.get(stories)?.stories.length, 1)
    assert.equal(reading.unsent().get(storyId)?.composition.text, "still works")

    const beforeRetry = mock.asked.length
    failing.delete("/api/appearance")
    await retryBoot()
    const retryPaths = mock.asked.slice(beforeRetry).sort()
    assert.deepEqual(
      retryPaths,
      ["/api/appearance", "/api/models/names"],
      "should only retry failed secondary endpoints",
    )
    assert.equal(registry.get(bootState).status, "degraded")
    assert.deepEqual(registry.get(bootState).failed, ["names"])

    const beforeSecond = mock.asked.length
    failing.clear()
    await retryBoot()
    assert.deepEqual(mock.asked.slice(beforeSecond), ["/api/models/names"])
    assert.equal(registry.get(bootState).status, "ready")
    assert.deepEqual(registry.get(bootState).failed, [])
  } finally {
    mock.restore()
  }
})

test("concurrent retryBoot calls share a single in-flight request batch", async () => {
  resetClient()
  const gate = Promise.withResolvers<void>()
  const failing = new Set(["/api/models/names"])
  const hold = new Map<string, Promise<void>>()
  const mock = installMockFetch({ fail: failing, hold })
  try {
    await boot()
    assert.equal(registry.get(bootState).status, "degraded")
    const before = mock.asked.length
    failing.clear()
    hold.set("/api/models/names", gate.promise)

    const p1 = retryBoot()
    assert.equal(registry.get(bootState).retrying, true)
    const p2 = retryBoot()
    gate.resolve()
    await Promise.all([p1, p2])

    assert.deepEqual(mock.asked.slice(before), ["/api/models/names"])
    assert.equal(registry.get(bootState).status, "ready")
    assert.equal(registry.get(bootState).retrying, false)
  } finally {
    mock.restore()
  }
})

test("clean empty server start resolves ready with no failed snapshots and dismissBootBanner is idempotent", async () => {
  resetClient()
  const mock = installMockFetch()
  try {
    await boot()
    assert.deepEqual(registry.get(bootState), INITIAL_BOOT_STATE)
    dismissBootBanner()
    assert.equal(registry.get(bootState).dismissed, true)
  } finally {
    mock.restore()
  }
})
