import { test } from "vite-plus/test"
import { CardId, HatId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { timelineNode } from "./fixtures.ts"
// The page over the reader (src/pages.ts) on a stubbed wire: close returns to the page under, the reader at the
// bottom; landing on a story decides card or reader, forgets what was under, closes the old story's stream, reads the
// story's card and picks up its turn in flight; no story at all lands on the first card's page; a delete of another
// story moves nothing, of the open one leaves its tab on the card's page with nothing in the slots; one Escape rule.
import assert from "node:assert/strict"
import {
  backOf,
  browse,
  close,
  deleteStory,
  editCard,
  escaping,
  land,
  newCard,
  open,
  openPreviewEditor,
  openSource,
  openStory,
  showCard,
  toHome,
} from "../src/pages.ts"
import { add, edit, select } from "../src/tabs.ts"
import { pickPage } from "../src/workspace-pages.ts"
import { activeOf, focus, page, tabs, focusCard } from "../src/tab-state.ts"
import { card } from "../src/card-view.ts"
import { cards, stories } from "../src/library.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { log } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { getPromptTreeMemory, openPromptTree, patchPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { fetchCard, fetchCardOf, fetchNodes } from "../src/wire.ts"
/** The sidebar's depth as these tests read it: the shelf, or a space past it (a card's workspace, the chat space). */
const layerOf = () =>
  registry.get(focus).kind === "shelf" ? "shelf" : registry.get(focus).kind === "card" ? "workspace" : "chat"

const node = (id: number, parent: number | null) => timelineNode(id, parent, "", "")
let nodes: unknown[] = [] // what GET /nodes answers
let greetings: unknown[] = [] // the story's card's, as GET /card answers
let views: unknown[] = []
const rows = [1, 2, 3, 7].map(
  (id) => ({ id: StoryId.make(id), card: CardId.make("first"), busy: null, title: null }) as unknown as StoryRow,
)
const made: StoryRow[] = [] // what POST /stories made
const listing = (current: number | null) => ({
  current: current === null ? null : StoryId.make(current),
  stories: current === null ? [] : [...rows, ...made],
})
const asked: string[] = [] // every path requested
let stream: AbortSignal
;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
  const path = String(url)
  asked.push(path)
  if (path === "/api" && init?.method === "POST") return new Response(null, { status: 204 })
  if (path === "/api/turn") {
    stream = init!.signal!
    return new Promise<Response>((_, reject) =>
      stream.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }),
    )
  }
  if (path === "/api/stories" && init?.method === "POST") {
    const { card: cid } = JSON.parse(init.body as string) as { card: string }
    const nextId = 100 + made.length
    made.push({ id: StoryId.make(nextId), card: CardId.make(cid), busy: null, title: null } as unknown as StoryRow)
    return new Response(JSON.stringify(listing(nextId)))
  }
  if (path === "/api/stories") return new Response(JSON.stringify(listing(registry.get(stories)?.current ?? null)))
  const body =
    path === "/api/nodes"
      ? { nodes, head: nodes.length ? (nodes.at(-1) as { id: number }).id : null }
      : path === "/api/card"
        ? {
            id: "first",
            origin: { via: "file" },
            input: "act",
            greetings,
            views,
            local: {},
          }
        : path === "/api/cards"
          ? [{ id: "first", title: "一" }]
          : path === "/api/cards/new"
            ? {
                card: { id: "made", title: JSON.parse(init?.body as string).title },
                cards: [{ id: "first" }, { id: "made" }],
              }
            : path.startsWith("/api/cards/")
              ? { id: path.split("/").at(-1), greetings: [] }
              : path.startsWith("/api/stories/") && init?.method === "DELETE"
                ? listing(2) // the server's pick: never followed
                : path.startsWith("/api/stories/")
                  ? listing(Number(path.split("/").at(-1)))
                  : [] // the settings' lists
  return new Response(JSON.stringify(body))
}
const at = () => registry.get(page)

// on a story in progress, the stack: each page returns to the one it covered
test("a page opens over the one below and closes back to it", async () => {
  nodes = [node(0, null)]
  await openStory(StoryId.make(1))
  open("workshop")
  assert.equal(at(), "workshop")
  close()
  assert.equal(at(), "reader")
  open("card")
  open("writing")
  assert.equal(at(), "writing")
  close()
  assert.equal(at(), "card")
  assert.equal(backOf(activeOf(registry.get(tabs))), "story")
  close()
  assert.equal(at(), "reader")
  close()
  assert.equal(at(), "reader") // nothing under the reader
})

test("Jumping to the preview's own editor returns to that page and keeps the preview under it (#219)", () => {
  // Jumping to the preview's own editor returns to that page and keeps the preview under it (#219): the two trade
  // places, neither stacked twice nor dropped; a different inspector node still gets its own return point.
  for (const source of ["settings", "writing", "timeline", "manuscript", { inspect: NodeId.make(1) }] as const) {
    open(source)
    open("prompt-tree")
    openSource(source)
    assert.deepEqual(at(), source)
    assert.deepEqual(activeOf(registry.get(tabs)).under, ["prompt-tree"])
    close()
    assert.equal(at(), "prompt-tree")
    close()
    assert.equal(at(), "reader")
  }
})

test("and back again: the Workshop's preview over the Prompt Tree it was jumped to from returns to it as it was le", () => {
  // and back again: the Workshop's preview over the Prompt Tree it was jumped to from returns to it as it was left, the
  // Workshop under it once more, however many times the author goes between the two
  registry.set(card, { id: "first" } as never)
  open("manuscript")
  openPromptTree({ owner: "card", cardId: CardId.make("first") })
  patchPromptTreeMemory(previewTab().id, { inputText: "Row on" })
  for (let i = 0; i < 2; i++) {
    void openPreviewEditor(CardId.make("first"), "manuscript")
    assert.equal(at(), "manuscript")
    assert.deepEqual(previewTab().under, ["prompt-tree"])
    openPromptTree({ owner: "card", cardId: CardId.make("first") })
    assert.equal(at(), "prompt-tree")
    assert.deepEqual(previewTab().under, ["manuscript"])
    assert.equal(getPromptTreeMemory(previewTab().id)?.inputText, "Row on")
  }
  close()
  assert.equal(at(), "manuscript")
  close()
  assert.equal(at(), "reader")
})

const previewTab = () => activeOf(registry.get(tabs))

test("a Prompt Tree opened from Settings, jumped to the Workshop: the Workshop's preview goes back to it", () => {
  // a Prompt Tree opened from Settings, jumped to the Workshop: the Workshop's preview goes back to it, and its Back
  // to Settings
  open("settings")
  openPromptTree({ owner: "hat", hatId: HatId.make("h") })
  patchPromptTreeMemory(previewTab().id, { cardId: CardId.make("first") })
  void openPreviewEditor(CardId.make("first"), "manuscript")
  assert.deepEqual([at(), previewTab().under], ["manuscript", ["settings", "prompt-tree"]])
  openPromptTree({ owner: "card", cardId: CardId.make("first") })
  assert.deepEqual([at(), previewTab().under], ["prompt-tree", ["settings", "manuscript"]])
  assert.equal(getPromptTreeMemory(previewTab().id)?.owner, "hat")
  close()
  close()
  assert.equal(at(), "settings")
  close()
  assert.equal(at(), "reader")
})

test("the preview had applied another card than its tab's: the Workshop on that card was opened over its address", async () => {
  // the preview had applied another card than its tab's: the Workshop on that card was opened over its address, and the
  // Workshop's preview closes back to it there
  open("settings")
  openPromptTree({ owner: "hat", hatId: HatId.make("h") })
  patchPromptTreeMemory(previewTab().id, { cardId: CardId.make("second") })
  await openPreviewEditor(CardId.make("second"), "manuscript")
  assert.deepEqual([at(), previewTab().card], ["manuscript", "second"])
  openPromptTree({ owner: "card", cardId: CardId.make("second") })
  assert.deepEqual([at(), previewTab().card, previewTab().under], ["prompt-tree", "first", ["settings"]])
  close()
  close()
  assert.equal(at(), "reader")
  open({ inspect: NodeId.make(1) })
  open("prompt-tree")
  openSource({ inspect: NodeId.make(2) })
  close()
  assert.equal(at(), "prompt-tree")
  close()
  assert.deepEqual(at(), { inspect: NodeId.make(1) })
  close()
})

test("the reader is under every page: opening it drops what covered it", () => {
  // the reader is under every page: opening it drops what covered it (Begin after browsing Writing from the card page)
  open("card")
  open("writing")
  open("card")
  open("reader")
  assert.equal(at(), "reader")
  close()
  assert.equal(at(), "reader")
})

test("Inspect from the Timeline returns to the Timeline; walking the Inspect page is no new return point", () => {
  open("timeline")
  open({ inspect: NodeId.make(1) })
  open({ inspect: NodeId.make(2) })
  assert.deepEqual(at(), { inspect: 2 })
  close()
  assert.equal(at(), "timeline")
})

test("landing: an empty log with an opening to pick lands on the card page with nothing under it, the old stream closed", async () => {
  nodes = []
  greetings = [{ text: "开场" }]
  open({ inspect: NodeId.make(1) })
  const previousStream = stream!
  await land(listing(3))
  assert.deepEqual([at(), previousStream.aborted, registry.get(stories)?.current], ["card", true, 3])
  close()
  assert.equal(at(), "reader")
})

test("an empty story that its reader can open is entered there: its stage takes it, or the card has no opening", async () => {
  nodes = []
  const stage = { id: "s", surface: "stage", html: "", mountOnEmpty: true }
  const entered = async (g: unknown[], v: unknown[]) => {
    greetings = g
    views = v
    await openStory(StoryId.make(1)) // away and back: the card's view is read afresh
    await openStory(StoryId.make(3))
    const landed = at()
    open("timeline")
    const mine = activeOf(registry.get(tabs)).id
    await add()
    await select(mine)
    assert.equal(at(), landed, "a tab come back to it is where it is entered")
    return landed
  }
  assert.equal(await entered([{ text: "开场" }], []), "card")
  assert.equal(await entered([{ text: "开场" }], [stage]), "reader")
  assert.equal(await entered([{ text: "开场" }], [{ ...stage, mountOnEmpty: undefined }]), "card")
  assert.equal(await entered([], []), "reader")
  greetings = views = []
})

test("a story in progress lands in the reader", async () => {
  nodes = [node(0, null)]
  open("writing")
  asked.length = 0
  await openStory(StoryId.make(2))
  assert.deepEqual([at(), registry.get(stories)?.current, registry.get(log).nodes.size], ["reader", 2, 1])
  assert.deepEqual([asked.includes("/api/turn"), asked.includes("/api/card")], [true, true])
})

test("no story at all (an empty library): the first card's page over home, no story route asked, nothing attached", async () => {
  asked.length = 0
  await land(listing(null))
  assert.deepEqual(
    [
      at(),
      backOf(activeOf(registry.get(tabs))),
      registry.get(card)?.id,
      registry.get(log).nodes.size,
      asked.includes("/api/turn"),
      asked.includes("/api/nodes"),
    ],
    ["card", "home", "first", 0, false, false],
  )
  await openStory(StoryId.make(2))
})

test("a delete of another story: nothing moves, whatever the server picks; of the open one", async () => {
  // a delete of another story: nothing moves, whatever the server picks; of the open one, its tab stays on the card's
  // page over home with the slots empty, and its id named again (a library made before autoincrement hands a deleted id
  // on) is read afresh
  await openStory(StoryId.make(1))
  open("timeline")
  const openStream = stream!
  await deleteStory(StoryId.make(7))
  assert.deepEqual(
    [at(), openStream.aborted, registry.get(log).nodes.size, registry.get(stories)?.current],
    ["timeline", false, 1, 1],
  )
  await deleteStory(StoryId.make(1))
  assert.deepEqual(
    [
      at(),
      backOf(activeOf(registry.get(tabs))),
      openStream.aborted,
      registry.get(log).nodes.size,
      registry.get(stories)?.current,
    ],
    ["card", "home", true, 0, null],
  )
  close()
  assert.deepEqual([at(), registry.get(focusCard), layerOf()], ["home", null, "shelf"])
  nodes = [node(0, null), node(1, 0)]
  await openStory(StoryId.make(1))
  assert.deepEqual([at(), registry.get(log).nodes.size], ["reader", 2])
})

test("The workshop: its list is a page on a tab with no card; New is a card on the shelf at once, the tab's card", async () => {
  // The workshop: its list is a page on a tab with no card; New is a card on the shelf at once, the tab's card, open in
  // the editor over the list; Back is the list, then home with the card let go. From a story, a card opens in the editor
  // over the reader and Back is the story again.
  await toHome()
  open("workshop")
  assert.deepEqual([at(), registry.get(focusCard), asked.at(-1)], ["workshop", null, "/api/cards"])
  await newCard("未命名卡片")
  assert.deepEqual(
    [at(), registry.get(focusCard), registry.get(cards).map((c) => c.id)],
    ["manuscript", "made", ["first", "made"]],
  )
  assert.equal(registry.get(card)?.id, "made") // the sidebar's workspace is on the card being written
  close()
  assert.deepEqual([at(), registry.get(focusCard), layerOf()], ["workshop", null, "shelf"]) // every card's list, no card's
  close()
  assert.deepEqual([at(), registry.get(focusCard), layerOf()], ["home", null, "shelf"])
  await openStory(StoryId.make(1))
  open("workshop")
  await editCard(CardId.make("made"))
  close()
  assert.deepEqual([at(), registry.get(focusCard)], ["workshop", "first"], "over a story, the list is that story's tab")
  await openStory(StoryId.make(1))
  await showCard(CardId.make("made"))
  open("workshop")
  await editCard(CardId.make("first"))
  close()
  assert.deepEqual([at(), activeOf(registry.get(tabs)).under], ["workshop", ["card"]])
  close()
  assert.equal(at(), "card", "the card's page under the list still has a card to show")
  assert.notEqual(registry.get(focusCard), null)
  await openStory(StoryId.make(1))
  await editCard(CardId.make("first"))
  assert.deepEqual([at(), registry.get(focusCard), activeOf(registry.get(tabs)).story], ["manuscript", "first", 1])
  close()
  await openStory(StoryId.make(1)) // the way back reads the story's own card again: wait for it
  assert.deepEqual([at(), registry.get(log).nodes.size], ["reader", 2])
})

test("The sidebar's pages are peers: one step back from any, and a tile's page picked again is left", async () => {
  const first = CardId.make("first")
  const under = () => activeOf(registry.get(tabs)).under
  const picks = {
    writing: () => pickPage("writing", () => open("writing")),
    "prompt-tree": () =>
      pickPage("prompt-tree", () => openPromptTree({ owner: "play", cardId: first, storyId: StoryId.make(1) })),
    manuscript: () => pickPage("manuscript", () => editCard(first)),
    card: () => pickPage("card", () => showCard(first)),
  }
  const kinds = ["writing", "prompt-tree", "manuscript", "card"] as const
  await openStory(StoryId.make(1))
  open("timeline")
  // each over each, from a page that is not of the sidebar's: the stack never grows, and that page is under them all
  for (const from of kinds)
    for (const to of kinds.filter((k) => k !== from)) {
      await picks[from]()
      await picks[to]()
      const cardUnder = from === "card" ? ["timeline", "card"] : ["timeline"]
      assert.deepEqual([at(), under()], [to, cardUnder], `${from} then ${to}`)
      while (at() !== "timeline") close()
    }
  for (const page of ["writing", "prompt-tree", "manuscript"] as const) {
    await picks[page]()
    await picks[page]()
    assert.equal(at(), "timeline", `${page} picked again is left`)
  }
  await picks.card()
  await picks.card()
  assert.deepEqual([at(), under()], ["card", ["timeline"]], "新建故事 again stays on the card's page")
  // the prompt tree's trial is found again through the page picked over it
  await openStory(StoryId.make(1))
  await picks["prompt-tree"]()
  const id = activeOf(registry.get(tabs)).id
  patchPromptTreeMemory(id, { inputText: "试一句" })
  await picks.writing()
  await picks["prompt-tree"]()
  assert.equal(getPromptTreeMemory(id)?.inputText, "试一句")
  // Writing's own preview is no pick of the sidebar's: Back from it is Writing
  await picks.writing()
  open("prompt-tree")
  close()
  assert.equal(at(), "writing")
  close()
  assert.equal(at(), "reader")
})

test("Every page has a way out, named for where it leads, down to home where there is no story", async () => {
  const from = () => backOf(activeOf(registry.get(tabs)))
  await openStory(StoryId.make(1))
  open("timeline")
  assert.equal(from(), "story")
  open({ inspect: NodeId.make(1) })
  assert.equal(from(), "page")
  await add("chat")
  open("workshop")
  assert.equal(from(), "chat")
  close()
  assert.equal(at(), "chat")
  await add()
  await showCard(CardId.make("lonely"))
  assert.equal(from(), "home")
  open("writing")
  assert.equal(from(), "page")
  close()
  close()
  assert.deepEqual([at(), layerOf()], ["home", "shelf"])
  // a tab whose card's page is all it has, and one whose story went from the library behind it
  for (const story of [null, StoryId.make(404)]) {
    edit({ story, card: CardId.make("lonely"), page: "card", under: [] })
    close()
    await openStory(StoryId.make(1))
    await toHome()
    edit({ story, card: CardId.make("lonely"), page: "card", under: [] })
    close()
    assert.deepEqual([at(), activeOf(registry.get(tabs)).card, layerOf()], ["home", null, "shelf"], `story ${story}`)
  }
})

test("Browsing a card with no stories lands on its page, whatever its id", async () => {
  registry.set(stories, { current: null, stories: rows })
  await browse(CardId.make("_free-chat"))
  assert.deepEqual([at(), activeOf(registry.get(tabs)).card], ["card", "_free-chat"])
})

test("Escape: a field that prevents it keeps it; a field is left first; else close", () => {
  assert.equal(escaping({ defaultPrevented: true, target: target("DIV") }, false), null)
  assert.equal(escaping({ defaultPrevented: false, target: target("INPUT") }, true), null)
  assert.equal(escaping({ defaultPrevented: false, target: target("INPUT") }, false), "blur")
  assert.equal(escaping({ defaultPrevented: false, target: target("TEXTAREA") }, false), "blur")
  assert.equal(escaping({ defaultPrevented: false, target: target("DIV", true) }, false), "blur")
  assert.equal(escaping({ defaultPrevented: false, target: target("BUTTON") }, false), "close")
  assert.equal(escaping({ defaultPrevented: false, target: null }, false), "close")
})

// Escape: a field that prevents it keeps it; a popover, dialog or drawer takes it; a field is left first; else close
const target = (tagName: string, isContentEditable = false) =>
  ({ tagName, isContentEditable }) as unknown as EventTarget

test("Failed reads reject before replacing the last good view or tree", async () => {
  const saved = [registry.get(card), registry.get(log)]
  for (const status of [404, 409, 500]) {
    ;(globalThis as any).fetch = async () => Response.json({ message: "read failed" }, { status })
    for (const read of [fetchCard, () => fetchCardOf("missing"), fetchNodes])
      await assert.rejects(read(), /read failed/)
    assert.deepEqual(registry.get(card), saved[0])
    assert.deepEqual(registry.get(log), saved[1])
  }
})
