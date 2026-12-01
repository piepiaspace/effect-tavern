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
import { activeOf, card, log, page, registry, stories, tabs, type CardView, type StoryRow } from "../src/store.ts"
import { add, select } from "../src/tabs.ts"
import { fetchCardOf, reuseUnchangedCardParts, timelineNeedsRefresh } from "../src/wire.ts"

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
  if (path === "/api") {
    if (refuse) return Response.json({ message: "no opening" }, { status: 500 })
    const change = { kind: "change", node: { id: 30, parent: null, turn: {} }, head: 30 }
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
  // Loading a card cannot reopen it over the Writing page chosen while waiting.
  gate = hold("/api/cards/slow")
  const slow = showCard(CardId.make("slow"))
  await gate.seen
  open("writing")
  gate.release()
  await slow
  assert.equal(registry.get(page), "writing")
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
  for (const editor of ["manuscript", "writing"] as const) {
    await openPreviewEditor(CardId.make("c2"), editor)
    assert.deepEqual([at().page, at().card], [editor, "c2"])
    close()
    await select(first)
    assert.deepEqual(at(), preview)
    assert.equal(registry.get(card)?.id, "browse")
  }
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
    [async () => open("writing"), ["writing", 3, "c3"]],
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
  // Card refresh keeps identical CompiledView and catalogs references, and only requests /nodes when projection inputs change.
  {
    const mk = (over: Record<string, unknown> = {}) =>
      ({
        id: CardId.make("c1"),
        title: "Card",
        hasPlayerCharacter: true,
        views: [
          { id: "v1", css: "", tree: [] },
          { id: "v2", css: ".a{}", tree: [] },
        ],
        media: { gallery: ["p"] },
        catalogs: { p: { items: [{ id: "a", url: "u" }] } },
        rules: { fields: [], actions: [] },
        layer: { names: { char: "A" }, products: [], entries: [{ id: "e1", title: "T1" }] },
        ...over,
      }) as unknown as CardView
    const a = mk()
    const sameContent = mk({ title: "Renamed", hasPlayerCharacter: false })
    const merged = reuseUnchangedCardParts(a, sameContent)
    assert.equal(merged.views, a.views)
    assert.equal(merged.catalogs, a.catalogs)
    assert.equal(timelineNeedsRefresh(a, merged), false)

    const oneViewChanged = mk({
      views: [
        { id: "v1", css: "", tree: [] },
        { id: "v2", css: ".b{}", tree: [] },
      ],
    })
    const partial = reuseUnchangedCardParts(a, oneViewChanged)
    assert.equal(partial.views?.[0], a.views?.[0])
    assert.notEqual(partial.views?.[1], a.views?.[1])
    assert.equal(timelineNeedsRefresh(a, partial), true)

    assert.equal(
      timelineNeedsRefresh(
        a,
        mk({ layer: { names: { char: "A", user: "B" }, products: [], entries: [{ id: "e1", title: "T1" }] } }),
      ),
      true,
    )
    assert.equal(timelineNeedsRefresh(mk({ views: [] }), mk({ views: [], title: "X" })), false)
  }
})

// Begin moves the page once: the card's page stays until the opening is there, then the reader, its card read once.
const seenPages: string[] = []

const fromStory = async () => {
  await openStory(StoryId.make(1))
  await showCard(CardId.make("c3"))
  registry.get(page)
  seenPages.length = asked.length = greeted.length = 0
}
