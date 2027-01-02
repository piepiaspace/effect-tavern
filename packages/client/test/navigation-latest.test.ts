import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The latest navigation wins (src/tabs.ts, src/reading.ts) on the live wire, each answer held until the test lets it
// go: a switch waits for none before it, and one that names no story of its own (the preview's editor, a conversation
// deleted) leaves the tab, `stories.current`, the timeline and the reader's card on one story.
import { card, storyCard } from "../src/card-view.ts"
import { deleteChats } from "../src/chat-pages.ts"
import { chatRows } from "../src/chat-rows.ts"
import { failure, held } from "../src/chat-state.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"
import { openPreviewEditor, openStory } from "../src/pages.ts"
import { reading } from "../src/reading.ts"
import { activeOf, type Tab, tabs } from "../src/tab-state.ts"
import { select } from "../src/tabs.ts"
import { log } from "../src/turn-state.ts"
import { opening } from "../src/turn.ts"
import { makeCardView, makeStoryRow } from "./fixtures.ts"

const rows = [1, 2, 3].map((id) => makeStoryRow({ id: StoryId.make(id), card: CardId.make(`c${id}`) }))
const chat = (id: number) => ({ id: StoryId.make(id), title: "", busy: false, turns: 0, updated: 0, settings: {} })
type Held = { readonly signal: AbortSignal | undefined; readonly release: () => void }
const slow = new Set<string>() // what is held: "story 2" is its three reads, else a path
const waiting = new Map<string, Held[]>()
const asked: string[] = []
const serve = globalThis.fetch

const answer = (path: string, story: number): unknown => {
  const id = path.split("/").at(-1)!
  if (path === "/api/card") return makeCardView({ id: CardId.make(`c${story}`) })
  if (path.startsWith("/api/cards/")) return makeCardView({ id: CardId.make(id) })
  if (path === "/api/nodes") return { nodes: [{ id: story, parent: null, turn: {} }], head: story }
  if (path.startsWith("/api/stories/")) return { current: Number(id), stories: rows }
  if (path.startsWith("/api/chats/")) return { chat: chat(Number(id)), nodes: [], head: null, next: 1, revision: null }
  return []
}
/** Time for whatever is free to go on to have gone on. */
const turns = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0))
}
const until = async (met: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !met(); i++) await new Promise((r) => setTimeout(r, 0))
  assert.ok(met(), `never came: ${String(met)}; asked ${asked.join(", ")}`)
}
const holds = (key: string, n: number) => until(() => (waiting.get(key)?.length ?? 0) >= n)
const release = (key: string) => {
  slow.delete(key)
  for (const h of waiting.get(key) ?? []) h.release()
}
const tab = (id: number, story: number | null, more: Partial<Tab> = {}): Tab => ({
  id,
  story: story === null ? null : StoryId.make(story),
  card: story === null ? null : CardId.make(`c${story}`),
  chat: null,
  page: story === null ? "home" : "reader",
  under: [],
  ...more,
})
const at = () => activeOf(registry.get(tabs))
/** The one story everything stands on: the tab, the listing's `current`, the timeline, the reader's card. */
const stands = () => [at().story, registry.get(stories)?.current, registry.get(log).head, storyCard.current?.id]

beforeEach(async () => {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url)
    const method = init?.method ?? "GET"
    asked.push(`${method} ${path}`)
    if (path === "/api/turn") return new Response(null, { status: 204 })
    const named = Number(new Headers(init?.headers).get("x-tavern-story"))
    const story = path.startsWith("/api/stories/") ? Number(path.split("/").at(-1)) : named
    const key = /^\/api\/(stories\/|nodes$|card$)/.test(path) ? `story ${story}` : path
    if (slow.has(key) && method !== "DELETE") {
      const gate = Promise.withResolvers<void>()
      init?.signal?.addEventListener("abort", () => gate.reject(init.signal!.reason), { once: true })
      waiting.set(key, [...(waiting.get(key) ?? []), { signal: init?.signal ?? undefined, release: gate.resolve }])
      await gate.promise
    }
    return Response.json(answer(path, story))
  }) as typeof fetch
  reading.deactivate()
  registry.set(stories, { current: null, stories: rows })
  registry.set(chatRows, [chat(91), chat(92)] as never)
  // on story 1, its reader drawn; the other tabs are where each test goes
  const list = [
    tab(100, null),
    tab(101, 1),
    tab(102, 2, { page: "manuscript", beside: StoryId.make(91) }),
    tab(103, 3, { page: "manuscript", beside: StoryId.make(92) }),
  ]
  registry.set(tabs, { list, active: 100 })
  await select(101)
  assert.deepEqual(stands(), [1, 1, 1, "c1"])
  asked.length = 0
})
afterEach(() => {
  for (const key of slow) release(key)
  waiting.clear()
  globalThis.fetch = serve
})

test("A → B → C: C lands while B's answers are still out, and B's land nowhere when they come", async () => {
  slow.add("story 2").add("/api/chats/91")
  const b = select(102)
  await holds("story 2", 3)
  await holds("/api/chats/91", 1) // beside the story's reads, not after them
  const c = select(103)
  await Promise.all([b, c])
  const landed = () => [...stands(), registry.get(held)?.id, registry.get(opening), registry.get(failure)]
  assert.deepEqual(landed(), [3, 3, 3, "c3", 92, false, null])
  assert.equal(waiting.get("/api/chats/91")![0].signal?.aborted, true)
  release("story 2")
  await turns()
  assert.deepEqual(landed(), [3, 3, 3, "c3", 92, false, null])
})

test("B on its way asked for again is one activation; B → C → B reads it afresh", async () => {
  slow.add("story 2")
  const puts = () => asked.filter((r) => r === "PUT /api/stories/2").length
  const first = openStory(StoryId.make(2))
  await holds("story 2", 3)
  const again = openStory(StoryId.make(2))
  await turns()
  assert.equal(puts(), 1)
  const away = openStory(StoryId.make(3))
  const back = openStory(StoryId.make(2))
  release("story 2")
  await Promise.all([first, again, away, back])
  assert.deepEqual(stands(), [2, 2, 2, "c2"])
})

test("the preview's editor opened while the tab's story is on its way: the story lands, its card with it", async () => {
  registry.update(tabs, (s) => ({
    ...s,
    list: s.list.map((t) => (t.id === 102 ? { ...t, page: "prompt-tree" as const } : t)),
  }))
  slow.add("story 2")
  const b = select(102)
  await holds("story 2", 3)
  const editor = openPreviewEditor(CardId.make("sample"))
  await turns()
  release("story 2")
  await Promise.all([b, editor])
  assert.deepEqual(stands(), [2, 2, 2, "c2"])
  assert.deepEqual([at().page, at().card, registry.get(card)?.id], ["manuscript", "sample", "sample"])
})

test("the preview's editor opened while the tab is leaving for another story: back on the tab's own", async () => {
  slow.add("story 2")
  const leaving = openStory(StoryId.make(2))
  await holds("story 2", 3)
  await Promise.all([openPreviewEditor(CardId.make("sample")), leaving])
  assert.deepEqual([stands(), at().page], [[1, 1, 1, "c1"], "manuscript"])
  release("story 2")
  await turns()
  assert.deepEqual(stands(), [1, 1, 1, "c1"])
})

test("the conversation beside the tab deleted while its story is on its way: the story lands, its card with it", async () => {
  slow.add("story 2").add("/api/chats/91")
  const b = select(102)
  await holds("story 2", 3)
  const deleted = deleteChats([StoryId.make(91)])
  await until(() => at().beside === undefined)
  release("story 2")
  await Promise.all([b, deleted])
  assert.deepEqual(stands(), [2, 2, 2, "c2"])
  assert.deepEqual([registry.get(held), registry.get(failure)], [null, null])
})
