import { beforeAll, test } from "vite-plus/test"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// Delay real wire reads across page/tab entry points; stale completions must not claim another destination.
import assert from "node:assert/strict"
import {
  begin,
  close,
  open,
  openPreviewEditor,
  openStory,
  openStoryPage,
  reached,
  showCard,
  toHome,
} from "../src/pages.ts"
import { activeOf, page, tabs } from "../src/tab-state.ts"
import { card } from "../src/card-view.ts"
import { log } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { add, navigating, select } from "../src/tabs.ts"
import { fetchCardOf } from "../src/wire.ts"
import { notify, toaster } from "../src/toast.ts"
import { chooseLocale, t } from "../src/i18n.ts"

const rows = [1, 2, 3].map((id) => ({ id: StoryId.make(id), card: CardId.make(`c${id}`), busy: null }) as StoryRow)
const gates = new Map<string, { started: () => void; wait: Promise<void> }>()
const hold = (path: string) => {
  let started!: () => void
  let release!: () => void
  const seen = new Promise<void>((resolve) => {
    started = resolve
  })
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  gates.set(path, { started, wait })
  return { seen, release }
}
const asked: string[] = [] // every request, as "METHOD path"
const greeted: number[] = [] // the story each opening was sent to
const empty = new Set<number>() // the stories with nothing in them yet
let greetings: unknown[] = []
let refuse = false // the next opening fails
const failPaths = new Map<string, number>() // path -> remaining 500 responses
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  const path = String(url)
  asked.push(`${init?.method ?? "GET"} ${path}`)
  if (path === "/api/turn") return new Response(null, { status: 204 })
  const story = Number(new Headers(init?.headers).get("x-tavern-story"))
  if (path === "/api") greeted.push(story)
  const gate = gates.get(path)
  if (gate) {
    gates.delete(path)
    gate.started()
    await gate.wait
  }
  const failCount = failPaths.get(path) ?? 0
  if (failCount > 0) {
    if (failCount === 1) failPaths.delete(path)
    else failPaths.set(path, failCount - 1)
    return Response.json({ message: "boom" }, { status: 500 })
  }
  if (path === "/api") {
    if (refuse) return Response.json({ message: "no opening" }, { status: 500 })
    const change = { kind: "change", revision: "r.1", node: { id: 30, parent: null, turn: {} }, head: 30 }
    return new Response(`data: ${JSON.stringify(change)}\n\nevent: end\ndata: {}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  }
  if (path.startsWith("/api/cards/")) return Response.json({ id: path.split("/").at(-1), greetings })
  if (path === "/api/card") return Response.json({ id: `c${story}`, greetings })
  if (path === "/api/nodes" && empty.has(story)) return Response.json({ nodes: [], head: null })
  if (path === "/api/nodes") return Response.json({ nodes: [{ id: story, parent: null, turn: {} }], head: story })
  if (path === "/api/stories" && init?.method === "POST") return Response.json({ current: 3, stories: rows })
  if (path === "/api/stories") return Response.json({ current: story || null, stories: rows })
  if (path.startsWith("/api/stories/")) return Response.json({ current: Number(path.split("/").at(-1)), stories: rows })
  return Response.json([])
}) as typeof fetch
const at = () => activeOf(registry.get(tabs))
let gate: ReturnType<typeof hold>
beforeAll(async () => {
  registry.set(stories, { current: null, stories: rows })
  await toHome()
  registry.set(card, { id: CardId.make("initial") } as CardView)
})

// Older reads, including same-tab refreshes, cannot overwrite a newer card read.
test("a late card answer does not replace the newer one", async () => {
  gate = hold("/api/cards/old")
  const old = fetchCardOf("old")
  await gate.seen
  await fetchCardOf("new")
  gate.release()
  await old
  assert.equal(registry.get(card)?.id, "new")
})

test("A card request already in flight is discarded when another card is picked", async () => {
  gate = hold("/api/cards/a")
  const a = showCard(CardId.make("a"))
  await gate.seen
  const b = showCard(CardId.make("b"))
  gate.release()
  await Promise.all([a, b])
  assert.deepEqual([at().card, registry.get(card)?.id, registry.get(page)], ["b", "b", "card"])
  // Loading a card cannot reopen it over the page chosen while waiting.
  gate = hold("/api/cards/slow")
  const slow = showCard(CardId.make("slow"))
  await gate.seen
  open("timeline")
  gate.release()
  await slow
  assert.equal(registry.get(page), "timeline")
  // Opening a story and switching tabs use the same queue; arrive must not overwrite the new home tab.
  await openStory(StoryId.make(1))
  const first = at().id
  gate = hold("/api/stories/2")
  const story = openStory(StoryId.make(2))
  await gate.seen
  const home = add()
  gate.release()
  await Promise.all([story, home])
  assert.deepEqual([at().story, registry.get(stories)?.current, registry.get(log).nodes.size], [null, null, 0])
  assert.equal(registry.get(tabs).list.find((t) => t.id === first)?.story, 1)
  // Returning to the original tab does not revive its superseded story request (A → B → A).
  await select(first)
  gate = hold("/api/stories/2")
  const otherStory = openStory(StoryId.make(2))
  await gate.seen
  const away = add()
  const back = select(first)
  gate.release()
  await Promise.all([otherStory, away, back])
  assert.deepEqual([at().story, registry.get(stories)?.current, registry.get(card)?.id], [1, 1, "c1"])
  // Following a preview source keeps its original story, browsed card and page stack for Back.
  await showCard(CardId.make("browse"))
  open("prompt-tree")
  const preview = at()
  await openPreviewEditor(CardId.make("c2"))
  assert.deepEqual([at().page, at().card], ["manuscript", "c2"])
  close()
  await select(first)
  assert.deepEqual(at(), preview)
  assert.equal(registry.get(card)?.id, "browse")
  await openStoryPage(StoryId.make(2), { inspect: NodeId.make(2) })
  assert.deepEqual([at().story, at().page, registry.get(stories)?.current], [2, { inspect: 2 }, 2])
  close()
  await select(first) // the active tab waits for its queued reads
  assert.deepEqual(at(), preview)
  assert.deepEqual([registry.get(stories)?.current, registry.get(card)?.id], [1, "browse"])
  gate = hold("/api/stories/2")
  const source = openStoryPage(StoryId.make(2), "timeline")
  await gate.seen
  const switchTab = add()
  gate.release()
  await Promise.all([source, switchTab])
  assert.deepEqual([at().page, at().story], ["home", null])
  await select(first)
  assert.deepEqual([at().page, at().story], ["prompt-tree", 1])
  // Browsing a card while a story opens preserves the tab's original story and restores its Reading.
  gate = hold("/api/stories/2")
  const opening = openStory(StoryId.make(2))
  await gate.seen
  const browse = showCard(CardId.make("browse"))
  gate.release()
  await Promise.all([opening, browse])
  assert.deepEqual(
    [at().story, registry.get(stories)?.current, at().card, registry.get(card)?.id],
    [1, 1, "browse", "browse"],
  )
  // Begin after leaving while its story was being made greets nothing, and the tab the player is on stays as it is.
  greetings = [{ text: "开场" }]
  empty.add(3)
  gate = hold("/api/stories")
  const creating = begin(CardId.make("c3"), 0, null)
  await gate.seen
  const leaving = add()
  gate.release()
  await Promise.all([creating, leaving])
  assert.deepEqual([at().story, registry.get(stories)?.current, greeted], [null, null, []])
  const watch = registry.subscribe(page, (p) => void seenPages.push(JSON.stringify(p)))
  await fromStory()
  gate = hold("/api")
  let beginning = begin(CardId.make("c3"), 0, null)
  await gate.seen
  assert.deepEqual([at().page, at().story, registry.get(log).nodes.size, seenPages], ["card", 3, 0, []])
  gate.release()
  await beginning
  assert.deepEqual([at().page, at().story, at().under, registry.get(log).head], ["reader", 3, [], 30])
  assert.deepEqual([seenPages, greeted], [['"reader"'], [3]])
  assert.equal(asked.filter((r) => r.startsWith("GET /api/card")).length, 1)
  // An opening that fails rejects and leaves the card's page; another try is in the story already made.
  await fromStory()
  refuse = true
  await assert.rejects(begin(CardId.make("c3"), 0, null))
  assert.deepEqual([at().page, at().story, seenPages], ["card", 3, []])
  refuse = false
  await begin(CardId.make("c3"), 0, StoryId.make(3))
  assert.deepEqual([at().page, at().story, seenPages, greeted], ["reader", 3, ['"reader"'], [3, 3]])
  assert.equal(asked.filter((r) => r === "POST /api/stories").length, 1)
  await openStory(StoryId.make(1))
  // Whoever goes elsewhere while the opening is on its way stays there: another page, another card's page, another story.
  for (const [go, expected] of [
    [async () => open("timeline"), ["timeline", 3, "c3"]],
    [() => showCard(CardId.make("other")), ["card", 3, "other"]],
    [() => openStory(StoryId.make(2)), ["reader", 2, "c2"]],
  ] as const) {
    await fromStory()
    gate = hold("/api")
    beginning = begin(CardId.make("c3"), 0, null)
    await gate.seen
    await go()
    gate.release()
    await beginning
    assert.deepEqual([at().page, at().story, at().card], expected)
  }
  // A card with no opening sends nothing: the reader at once, on its empty line.
  greetings = []
  await fromStory()
  await begin(CardId.make("c3"), 0, null)
  assert.deepEqual([at().page, at().story, seenPages, greeted], ["reader", 3, ['"reader"'], []])
  watch()
  // What covers the stage is lifted by the navigation that landed, and by no other.
  gate = hold("/api/stories/2")
  const passed = reached(() => openStory(StoryId.make(2)))
  await gate.seen
  const latest = reached(() => openStory(StoryId.make(1)))
  gate.release()
  assert.deepEqual([await passed, await latest, at().story], [false, true, 1])
  await assert.rejects(reached(() => Promise.reject(new Error("read failed"))))
})

test("navigating tracks in-flight work, surfaces deduplicated retry toasts on failure, and suppresses stale errors", async () => {
  notify.dismiss()
  chooseLocale("en")
  assert.equal(registry.get(navigating), false)
  const retry = async () => {
    const errToast = toaster.toasts().find((x) => x.id === "navigation:error")
    assert.ok(errToast?.action?.onAction)
    await (errToast.action.onAction as () => void | Promise<void>)()
    await select(at().id)
  }

  // 1. navigating stays true while work is in flight and returns to false once settled
  gate = hold("/api/stories/2")
  const moving = openStory(StoryId.make(2))
  assert.equal(registry.get(navigating), true)
  await gate.seen
  assert.equal(registry.get(navigating), true)
  gate.release()
  await moving
  assert.equal(registry.get(navigating), false)

  // 2. reading.activate() failure shows one deduplicated localized error toast with a working Retry action
  failPaths.set("/api/stories/1", 1)
  await openStory(StoryId.make(1))
  assert.equal(registry.get(navigating), false)
  let errToasts = toaster.toasts().filter((x) => x.id === "navigation:error")
  assert.equal(errToasts.length, 1)
  assert.equal(errToasts[0]?.type, "error")
  assert.equal(errToasts[0]?.description, t("common.navigationFailed"))
  assert.equal(errToasts[0]?.action?.label, t("common.retry"))
  // Retry succeeds and dismisses the error toast
  await retry()
  assert.equal(at().story, 1)
  assert.equal(toaster.toasts().filter((x) => x.id === "navigation:error").length, 0)

  // 3. wire.fetchTabCard() failure surfaces localized toast in zh-CN and retries cleanly
  chooseLocale("zh-CN")
  failPaths.set("/api/cards/c2", 1)
  await showCard(CardId.make("c2"))
  errToasts = toaster.toasts().filter((x) => x.id === "navigation:error")
  assert.equal(errToasts.length, 1)
  assert.equal(errToasts[0]?.description, t("common.navigationFailed"))
  assert.equal(errToasts[0]?.action?.label, t("common.retry"))
  await retry()
  assert.equal(registry.get(card)?.id, "c2")
  assert.equal(toaster.toasts().filter((x) => x.id === "navigation:error").length, 0)

  // 4. wire.fetchSettings() failure surfaces the same deduplicated error toast with retry
  chooseLocale("en")
  failPaths.set("/api/providers", 1)
  open("settings")
  await select(at().id)
  errToasts = toaster.toasts().filter((x) => x.id === "navigation:error")
  assert.equal(errToasts.length, 1)
  assert.equal(errToasts[0]?.description, t("common.navigationFailed"))
  await retry()
  assert.equal(toaster.toasts().filter((x) => x.id === "navigation:error").length, 0)

  // 5. Superseding a slow navigation before it rejects suppresses the stale error toast
  gate = hold("/api/stories/2")
  failPaths.set("/api/stories/2", 1)
  const slowFail = openStory(StoryId.make(2))
  await gate.seen
  const newer = openStory(StoryId.make(1))
  gate.release()
  await Promise.all([slowFail, newer])
  assert.equal(at().story, 1)
  assert.equal(registry.get(navigating), false)
  assert.equal(toaster.toasts().filter((x) => x.id === "navigation:error").length, 0)
  notify.dismiss()
})

// Begin moves the page once: the card's page stays until the opening is there, then the reader, its card read once.
const seenPages: string[] = []

const fromStory = async () => {
  await openStory(StoryId.make(1))
  await showCard(CardId.make("c3"))
  registry.get(page)
  seenPages.length = asked.length = greeted.length = 0
}
