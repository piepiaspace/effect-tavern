import { beforeAll, test } from "vite-plus/test"
import { CardId, ModelId, NodeId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { composition, updateComposition } from "../src/composition.ts"
import { lineOf } from "../src/prompt-draft.ts"
import {
  activeOf,
  besideDraft,
  conversationOf,
  draftKeyOf,
  focus,
  homeDrafts,
  isHome,
  page,
  setHomeDraft,
  tabs,
  focusCard,
} from "../src/tab-state.ts"
import { apply, settle } from "../src/story-events.ts"
import { expandBeside, followCard, newBeside, showBeside, talkBeside } from "../src/chat-box.ts"
import { sendFirst, talkHere } from "../src/chat-pages.ts"
import { failure, held, running, sendLine } from "../src/chat-state.ts"
import { draftSettings, dropLine, setDraftSettings, lines, setLine } from "../src/chat-lines.ts"
import { card } from "../src/card-view.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { log, working } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { cards, stories } from "../src/library.ts"
// The tabs (src/tabs.ts) over one Reading on a faked wire: a tab keeps its page stack and scroll, a switch to another
// story activates it once and a switch to the same story (a mirror) not at all; "+" is always a home tab with nothing
// in the slots and no story named, so a turn left running and a line half typed stay the story's; the active tab
// clicked again does nothing; another card browsed from a story tab keeps the story for Escape, and a card entered from
// a home tab pushes the card page over home (Back returns to home and the shelf); × hands over to its right neighbour
// first, and on the last tab leaves a home tab; eight at most; a deleted story's tab stays as its card's page over
// home, the others stay put; the device's list comes back without the stories the listing does not name; a turn's
// stages mark its row busy, and its end seen from elsewhere marks it unread until a tab of it is activated; a fresh
// start lands on a home tab beside the remembered ones.
import * as L from "@effect-tavern/runtime/src/log.ts"
import assert from "node:assert/strict"
import { backOf, browse, close, editCard, onDelete, open, openStory, pick, showCard, toHome } from "../src/pages.ts"
import { createReading, reading } from "../src/reading.ts"
import {
  add,
  CAP,
  home,
  openChatTab,
  openStoryTab,
  remove,
  restore,
  scroll,
  select,
  shed,
  unread,
} from "../src/tabs.ts"
import { workshopDesk } from "../src/workshop-desk.ts"
import { makeStoryRow } from "./fixtures.ts"
/** The sidebar's depth as these tests read it: the shelf, or a space past it (a card's workspace, the chat space). */
const layerOf = () =>
  registry.get(focus).kind === "shelf" ? "shelf" : registry.get(focus).kind === "card" ? "workspace" : "chat"

const row = (id: number, cardId: string, updated = id): StoryRow =>
  makeStoryRow({ id: StoryId.make(id), card: CardId.make(cardId), updated, turns: 1 })
let rows = [row(1, "a"), row(2, "b"), row(3, "a")]
const cardOf = (id: number | null | undefined) => rows.find((s) => s.id === id)?.card
const opened: number[] = [] // the stories the Reading read afresh: one per real switch
Object.assign(
  reading,
  createReading({
    openStory: async (id) => (opened.push(id), { current: id, stories: rows }),
    readNodes: async () => () =>
      registry.set(log, L.of({ nodes: [{ id: 0, parent: null }] as any, head: NodeId.make(0) })),
    readCard: async (id) => () => registry.set(card, { id: cardOf(id) } as CardView),
    attach: () => {},
    abandon: settle, // as turn.ts's: the draft, the stage and the error dropped
  }),
)
// what tabs.ts and pages.ts read on their own: the open story's card, a card by id
;(globalThis as any).fetch = async (url: string) => {
  const path = String(url)
  const body =
    path === "/api/appearance"
      ? {}
      : path === "/api/card"
        ? { id: cardOf(registry.get(stories)?.current) }
        : { id: path.split("/").at(-1) }
  return new Response(JSON.stringify(body))
}
let top = 0
const restored: number[] = []
scroll.get = () => top
scroll.set = (n) => void restored.push(n)
const tab = () => activeOf(registry.get(tabs))
const ids = () => registry.get(tabs).list.map((t) => t.id)
const busy = (id: number) => registry.get(stories)?.stories.find((s) => s.id === id)?.busy ?? null

// A in the first tab, a page over it, scrolled, a line half typed and a turn running: its row is busy
let A: number
beforeAll(async () => {
  registry.set(stories, { current: null, stories: rows })
  await openStory(StoryId.make(1))
  A = tab().id
  open("timeline")
  top = 120
  updateComposition({ text: "半句", note: "", noteOpen: false })
  apply({ kind: "stage", phase: "lookup" })
})
test("a tab shows its story at work", () => {
  assert.deepEqual([registry.get(working), busy(1)], [true, "lookup"])
})

test('"+": always a home tab, never a mirror of A: the slots empty, no story named, the sidebar on the shelf', async () => {
  // "+": always a home tab, never a mirror of A: the slots empty, no story named, the sidebar on the shelf, A's row still
  // busy
  await add()
  assert.deepEqual([tab().story, tab().card, registry.get(page), layerOf(), opened], [null, null, "home", "shelf", [1]])
  assert.deepEqual(
    [
      registry.get(composition).text,
      registry.get(working),
      registry.get(log).nodes.size,
      registry.get(stories)?.current,
      busy(1),
    ],
    ["", false, 0, null, "lookup"],
  )
})

test("a home tab is the bottom of its stack: Escape and its own click leave it on home", () => {
  close()
  pick(tab().id)
  assert.equal(registry.get(page), "home")
})

test("A's turn ends, read by a listing refresh while this tab is active: A is unread", () => {
  rows = rows.map((s) => ({ ...s, busy: null }))
  registry.set(stories, { current: null, stories: rows })
  assert.deepEqual([...registry.get(unread)], [1])
})

test("B browsed in the new tab: the active tab is on it", async () => {
  await browse(CardId.make("b"))
  const B = tab().id
  assert.deepEqual([tab().story, registry.get(focusCard), registry.get(card)?.id, opened], [2, "b", "b", [1, 2]])
  top = 40
  // back to A's tab: its stack, scroll and line, A activated once, its mark gone
  pick(A)
  await select(A) // the switch pick started, done
  assert.deepEqual([registry.get(page), registry.get(focusCard), registry.get(card)?.id], ["timeline", "a", "a"])
  assert.deepEqual(
    [opened, restored, registry.get(composition).text, registry.get(unread).size],
    [[1, 2, 1], [120], "半句", 0],
  )
  // the active tab clicked again does nothing; each page's own Back returns to the reader
  pick(A)
  assert.equal(registry.get(page), "timeline")
  close()
  assert.equal(registry.get(page), "reader")
  // another card's page browsed from A's tab: the tab keeps A, and Escape takes it back with its card
  await showCard(CardId.make("b"))
  assert.deepEqual([tab().story, tab().card, registry.get(page)], [1, "b", "card"])
  close()
  await new Promise((r) => setTimeout(r, 0)) // the story's card, read again
  assert.deepEqual([tab().story, tab().card, registry.get(page), registry.get(card)?.id], [1, "a", "reader", "a"])
  // a mirror: another tab on A (made through a card tab, so A is read once more), then between the two: no activation
  await add()
  await openStory(StoryId.make(1))
  const M = tab().id
  const n = opened.length
  await select(A)
  await select(M)
  assert.deepEqual([tab().story, opened.length], [1, n])
  // back to B and to the mirror: one activation each way
  await select(B)
  await select(M)
  assert.deepEqual(opened.slice(n), [2, 1])
  // ×: the active one hands over to its right neighbour first, the left at the end; on the last tab it resets to a home
  // tab (a home tab already on home is untouched)
  assert.deepEqual(ids(), [A, B, M])
  await select(B)
  await remove(B)
  assert.deepEqual([ids(), tab().id], [[A, M], M])
  await remove(M)
  assert.deepEqual([ids(), tab().id], [[A], A])
  await remove(A) // the last tab, on story 1: replaced by a fresh home tab
  const N = tab().id
  assert.deepEqual([ids(), N !== A, isHome(tab()), registry.get(page), layerOf()], [[N], true, true, "home", "shelf"])
  await remove(N) // already a home tab on home: nothing
  assert.deepEqual(ids(), [N])
  // eight at most: a "+" on a full strip drops the oldest tab but the active one
  await select(N)
  for (let i = 1; i < CAP; i++) await add()
  await select(N)
  await add()
  assert.equal(ids().length, CAP)
  assert.ok(ids().includes(N) && tab().story === null) // N was the oldest, but active when "+" was pressed
})

test("a tab on story 2 left for a tab on 3", async () => {
  await browse(CardId.make("b"))
  const D = tab().id
  await add()
  await openStory(StoryId.make(3))
  const E = tab().id
  // a delete while on a card tab: nothing moves
  await add()
  const F = tab().id
  await onDelete({ current: StoryId.make(1), stories: rows.filter((s) => s.id !== 2) }, [StoryId.make(2)])
  const d = registry.get(tabs).list.find((t) => t.id === D)!
  assert.deepEqual([d.story, d.card, d.page, d.under], [null, "b", "card", ["home"]]) // story 2's tab: its card's page over home
  assert.deepEqual([tab().id, tab().story, registry.get(stories)?.current], [F, null, null])
  // the active tab's story deleted: that tab is a card tab on its card over home, the slots empty, the other tabs intact
  await select(E)
  const before = registry.get(tabs).list.filter((t) => t.id !== E)
  await onDelete({ current: StoryId.make(1), stories: rows.filter((s) => s.id !== 2 && s.id !== 3) }, [StoryId.make(3)])
  assert.deepEqual(
    [
      tab().id,
      tab().story,
      tab().card,
      registry.get(page),
      backOf(tab()),
      registry.get(stories)?.current,
      registry.get(log).nodes.size,
    ],
    [E, null, "a", "card", "home", null, 0],
  )
  assert.deepEqual(
    registry.get(tabs).list.filter((t) => t.id !== E),
    before,
  )
})

test("the device's list: a story the listing does not name and a card the shelf lacks drop; the active one by index", async () => {
  const lib = { stories: [row(1, "a"), row(3, "a")] }
  const back = restore(
    JSON.stringify({
      tabs: [
        { story: 1, card: "a" },
        { story: 9, card: "a" },
        { story: null, card: "b" },
        { story: null, card: "z" },
      ],
      active: 2,
    }),
    lib,
    [{ id: CardId.make("a") }, { id: CardId.make("b") }],
  )!
  assert.deepEqual(
    back.list.map((t) => [t.story, t.card, t.page, t.under]),
    [
      [1, "a", "reader", []],
      [null, "b", "card", ["home"]],
    ],
  )
  assert.equal(back.active, back.list[1].id)
  // a restored tab keeps its page and return stack (workshop, inspect over timeline, writing over a card tab)
  const stacked = restore(
    JSON.stringify({
      tabs: [
        { story: 1, card: "a", page: { inspect: 0 }, under: ["timeline"] },
        { story: null, card: "b", page: "workshop", under: ["home", "card"] },
        { story: null, card: null, page: "settings", under: ["home"] },
        { story: null, card: null, page: "workshop", under: ["home"] }, // the workshop's list needs no card
        { story: null, card: "b", page: "manuscript", under: ["home", "workshop"] }, // a card open in it
        { story: null, card: null, page: "manuscript" }, // an editor with no card to edit: home
      ],
      active: 0,
    }),
    lib,
    [{ id: CardId.make("a") }, { id: CardId.make("b") }],
  )!
  assert.deepEqual(
    stacked.list.map((t) => [t.story, t.card, t.page, t.under]),
    [
      [1, "a", { inspect: 0 }, ["timeline"]],
      [null, "b", "workshop", ["home", "card"]],
      [null, null, "settings", ["home"]],
      [null, null, "workshop", ["home"]],
      [null, "b", "manuscript", ["home", "workshop"]],
      [null, null, "home", []],
    ],
  )
  assert.equal(restore("not json", lib, []), null)
  assert.equal(restore(JSON.stringify({ tabs: [{ story: 9 }] }), lib, []), null)
  // a turn that ends under the active tab is not unread
  await openStory(StoryId.make(1))
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "error", message: "x" })
  assert.deepEqual([busy(1), registry.get(unread).size], [null, 0])
  // home: a home tab (no story, no card) comes back from the device as one; a fresh start keeps the remembered list
  // and lands on a home tab, the one it has or a new one at the end (on a full strip the oldest goes), the slots empty
  const homed = restore(
    JSON.stringify({
      tabs: [
        { story: 1, card: "a" },
        { story: null, card: null },
      ],
      active: 0,
    }),
    lib,
    [],
  )!
  assert.deepEqual(
    homed.list.map((t) => [t.story, t.card, t.page]),
    [
      [1, "a", "reader"],
      [null, null, "home"],
    ],
  )
  await home(homed)
  assert.deepEqual(
    [ids(), tab().id, registry.get(page), layerOf(), registry.get(stories)?.current],
    [homed.list.map((t) => t.id), homed.list[1].id, "home", "shelf", null],
  )
  const full = restore(JSON.stringify({ tabs: Array.from({ length: CAP }, () => ({ story: 1, card: "a" })) }), lib, [])!
  await home(full)
  assert.deepEqual([ids().length, ids().includes(full.list[0].id), registry.get(page)], [CAP, false, "home"])
  // a card entered from a home tab pushes its card page over home: Back returns to home and puts the sidebar back on the
  // shelf; settings opened from home or a card page returns there on close without adding a tab
  const H = tab().id
  open("settings")
  assert.deepEqual([tab().id, registry.get(page)], [H, "settings"])
  close()
  assert.deepEqual([tab().id, isHome(tab()), registry.get(page)], [H, true, "home"])
  await showCard(CardId.make("b"))
  assert.deepEqual(
    [tab().id, tab().card, registry.get(page), tab().under, backOf(tab())],
    [H, "b", "card", ["home"], "home"],
  )
  open("settings")
  close()
  assert.deepEqual([tab().id, tab().card, registry.get(page), backOf(tab())], [H, "b", "card", "home"])
  close()
  assert.deepEqual([tab().id, isHome(tab()), registry.get(page), layerOf()], [H, true, "home", "shelf"])
  // switching to a story tab puts the sidebar on its card's workspace (the newest of the restored ones: "+" on the full
  // strip dropped the oldest); `< 所有卡片` (toHome) takes the active tab and the sidebar back to home and the shelf
  await select(full.list.at(-1)!.id)
  assert.equal(layerOf(), "workspace")
  updateComposition({ text: "留字", note: "", noteOpen: false })
  await toHome()
  assert.deepEqual(
    [isHome(tab()), registry.get(page), layerOf(), registry.get(stories)?.current, registry.get(composition).text],
    [true, "home", "shelf", null, ""],
  )
  await openStory(StoryId.make(1))
  assert.equal(registry.get(composition).text, "留字")
  // a card removed from the shelf (shed): a tab on its page is a home tab, the settings page the removal was made from
  // stays up over home, and a story tab (the server would have refused its card) is left alone
  await select(H)
  await showCard(CardId.make("b"))
  open("settings")
  const story = registry.get(tabs).list.find((t) => t.story !== null)!
  shed(CardId.make("b"))
  assert.deepEqual([tab().card, tab().story, registry.get(page), tab().under], [null, null, "settings", ["home"]])
  assert.deepEqual(
    registry.get(tabs).list.find((t) => t.id === story.id),
    story,
  )
  close()
  assert.deepEqual([isHome(tab()), registry.get(page), layerOf()], [true, "home", "shelf"])
})

test("a story's tab that was browsing the removed card (showCard keeps the story): back on its story's own card", async () => {
  // a story's tab that was browsing the removed card (showCard keeps the story): back on its story's own card, the
  // removed card's page out of its stack, so closing the settings lands on the story and not on a card that is gone
  await openStory(StoryId.make(1))
  const own = tab().card
  await showCard(CardId.make("b"))
  open("settings")
  assert.deepEqual([tab().story, tab().card, tab().under.includes("card")], [1, "b", true])
  shed(CardId.make("b"))
  assert.deepEqual(
    [tab().story, tab().card, registry.get(page), tab().under.includes("card")],
    [1, own, "settings", false],
  )
  close()
  assert.notEqual(registry.get(page), "card")
  await showCard(CardId.make("b"))
  shed(CardId.make("b")) // removed while its page is the one showing
  assert.deepEqual([tab().story, tab().card, registry.get(page), tab().under], [1, own, "reader", []])
  // a card open in the workshop when it is removed: a story's tab is back on its story, a tab with no story on the
  // workshop's list (a home tab under it)
  await editCard(CardId.make("b"))
  assert.deepEqual([tab().story, tab().card, registry.get(page)], [1, "b", "manuscript"])
  shed(CardId.make("b"))
  assert.deepEqual([tab().story, tab().card, registry.get(page), tab().under], [1, own, "reader", []])
  await toHome()
  open("workshop")
  await editCard(CardId.make("b"))
  assert.deepEqual([tab().card, registry.get(page), tab().under], ["b", "manuscript", ["home", "workshop"]])
  shed(CardId.make("b"))
  assert.deepEqual([isHome(tab()), registry.get(page), tab().under], [true, "workshop", ["home"]])
  close()
  assert.deepEqual([registry.get(page), layerOf()], ["home", "shelf"])
})

test("a story-less tab restores on its card's page, whatever the card's id, and is dropped when the card is gone", () => {
  const saved = JSON.stringify({
    tabs: [{ story: null, card: "_free-chat", page: "card", under: ["home"] }],
    active: 0,
  })
  const kept = restore(saved, { stories: [] }, [{ id: CardId.make("_free-chat") }])
  assert.deepEqual([kept?.list[0].card, kept?.list[0].page, kept?.list[0].under], ["_free-chat", "card", ["home"]])
  assert.equal(restore(saved, { stories: [] }, []), null)
})

test("closing a home tab drops its per-tab draft", async () => {
  await add()
  const draftedTab = tab().id
  setHomeDraft(draftedTab, lineOf("未发完的草稿"))
  assert.equal(registry.get(homeDrafts)[draftedTab]?.text, "未发完的草稿")
  await remove(draftedTab)
  assert.equal(registry.get(homeDrafts)[draftedTab], undefined)
})

test("chat stays beneath the workshop on Back, reload and removal of the edited card", async () => {
  const card = CardId.make("b")
  await add("chat")
  await editCard(card)
  assert.equal(backOf(tab()), "chat")
  close()
  assert.deepEqual([tab().page, tab().card, layerOf()], ["chat", null, "chat"])
  open("workshop")
  await editCard(card)
  const saved = JSON.stringify({ tabs: [tab()], active: 0 })
  const restored = restore(saved, null, [{ id: card }])!.list[0]
  assert.deepEqual(
    [restored.page, restored.card, restored.chat, restored.under],
    ["manuscript", card, "draft", ["workshop"]],
  )
  close()
  assert.deepEqual([tab().page, tab().card, layerOf()], ["workshop", null, "chat"])
  await editCard(card)
  shed(card)
  assert.deepEqual([tab().page, tab().card, layerOf()], ["workshop", null, "chat"])
  close()
  assert.deepEqual([tab().page, tab().chat, layerOf()], ["chat", "draft", "chat"])
  open("settings")
  await editCard(card)
  close()
  assert.deepEqual([tab().page, tab().card, tab().chat], ["settings", null, "draft"])
  close()
  assert.deepEqual([tab().page, tab().chat], ["chat", "draft"])
  const chat = StoryId.make(80)
  const calls = { calls: NodeId.make(0) }
  const inspected = restore(
    JSON.stringify({ tabs: [{ ...tab(), chat, page: calls }], active: 0 }),
    null,
    [],
    [{ id: chat }],
  )!.list[0]
  assert.deepEqual([inspected.chat, inspected.page, inspected.under], [chat, calls, []])
})

test("a conversation or a story opens in the tab already on it, else in one of its own", async () => {
  const chat = StoryId.make(90)
  await add()
  const from = tab()
  await openChatTab(chat)
  const own = tab()
  assert.deepEqual([own.page, own.chat, own.story, own.under], ["chat", chat, null, []])
  assert.ok(ids().includes(from.id) && own.id !== from.id)
  await openStoryTab(StoryId.make(2))
  const reader = tab()
  assert.deepEqual([reader.page, reader.story, reader.chat, reader.card], ["reader", 2, null, "b"])
  const strip = ids()
  await openChatTab(chat)
  assert.equal(tab().id, own.id)
  open("settings")
  await openStoryTab(StoryId.make(2))
  await openChatTab(chat)
  assert.deepEqual([tab().id, tab().page, tab().under], [own.id, "chat", []])
  assert.deepEqual(ids(), strip)
})

test("a talk beside the workshop is a place of its own: the tab's address, line and Back stay as they were", async () => {
  const card = { kind: "card", id: "b", label: "b" } as const
  await add("chat")
  const { id } = tab()
  setHomeDraft(id, lineOf("自己的话"))
  await editCard(CardId.make("b"))
  talkBeside({ card })
  assert.deepEqual(
    [tab().page, tab().chat, tab().beside, conversationOf(tab())],
    ["manuscript", "draft", "draft", "draft"],
  )
  assert.equal(draftKeyOf(tab()), besideDraft(id))
  assert.equal(registry.get(homeDrafts)[besideDraft(id)]?.text, "")
  assert.deepEqual(
    registry.get(homeDrafts)[besideDraft(id)]?.refs.map((r) => r.id),
    ["b"],
  )
  assert.equal(registry.get(draftSettings)[besideDraft(id)]?.mode, "agent")
  setHomeDraft(besideDraft(id), { ...registry.get(homeDrafts)[besideDraft(id)], text: "看看这张卡" })
  // a reload brings the talk back with what is typed in it, apart from the tab's own
  const saved = {
    ...tab(),
    draft: lineOf("自己的话"),
    aside: { draft: lineOf("看看这张卡"), settings: { mode: "agent" } },
  }
  const back = restore(JSON.stringify({ tabs: [saved], active: 0 }), null, [{ id: CardId.make("b") }])!.list[0]
  assert.equal(conversationOf(back), "draft")
  assert.deepEqual(
    [back.id, draftKeyOf(back)].map((key) => registry.get(homeDrafts)[key]?.text),
    ["自己的话", "看看这张卡"],
  )
  assert.equal(registry.get(draftSettings)[draftKeyOf(back)]?.mode, "agent")
  close()
  assert.deepEqual([tab().page, draftKeyOf(tab()), registry.get(homeDrafts)[id]?.text], ["chat", id, "自己的话"])
  await remove(id)
  assert.equal(registry.get(homeDrafts)[besideDraft(id)], undefined)
})

test("the talk beside the workshop names the card on the stage, one at a time, and leaves the player's own @ alone", async () => {
  const card = (id: string) => ({ kind: "card", id, label: id }) as const
  await add("chat")
  await editCard(CardId.make("a"))
  followCard(card("a"))
  const key = () => draftKeyOf(tab())
  const named = () => registry.get(homeDrafts)[key()]?.refs.map((r) => r.id)
  assert.equal(named(), undefined, "a talk with no card in it is given none unasked")
  talkBeside({ card: card("a") })
  talkBeside({ card: card("a") })
  assert.deepEqual(named(), ["a"])
  const mentioned = registry.get(homeDrafts)[key()]
  setHomeDraft(key(), { ...mentioned, refs: [card("c"), ...mentioned.refs] })
  followCard(card("b"))
  assert.deepEqual(named(), ["c", "b"])
  followCard(card("c"))
  assert.deepEqual(named(), ["c"], "the one the player named is not named twice")
})

test("another conversation beside the workshop leaves the draft begun there, over a reload too", async () => {
  const chat = StoryId.make(90)
  await add()
  const { id } = tab()
  await editCard(CardId.make("b"))
  assert.equal(talkHere(), false)
  registry.set(cards, [])
  newBeside()
  setHomeDraft(besideDraft(id), lineOf("写到一半"))
  registry.set(held, { id: chat, log: L.of<ChatTurn>(), revision: null, settings: {}, inherited: null })
  showBeside(chat)
  assert.deepEqual([tab().page, conversationOf(tab()), talkHere()], ["manuscript", chat, true])
  const saved = { ...tab(), aside: { draft: lineOf("写到一半"), settings: { mode: "agent" } } }
  const back = restore(JSON.stringify({ tabs: [saved], active: 0 }), null, [{ id: CardId.make("b") }], [{ id: chat }])!
    .list[0]
  assert.deepEqual([back.beside, registry.get(homeDrafts)[besideDraft(back.id)]?.text], [chat, "写到一半"])
  newBeside()
  assert.deepEqual([draftKeyOf(tab()), registry.get(homeDrafts)[besideDraft(id)]?.text], [besideDraft(id), "写到一半"])
})

test("a draft beside the workshop takes the whole stage over no other unsent words", async () => {
  await add()
  const { id } = tab()
  setHomeDraft(id, lineOf("首页的话"))
  await editCard(CardId.make("b"))
  registry.set(cards, [])
  newBeside()
  const model = { provider: ProviderId.make("relay"), model: ModelId.make("ferryman") }
  setHomeDraft(besideDraft(id), lineOf("助手的话"))
  setDraftSettings(besideDraft(id), { model })
  await expandBeside()
  const there = tab()
  assert.notEqual(there.id, id)
  assert.deepEqual([there.page, there.chat, there.beside], ["chat", "draft", undefined])
  const words = [id, there.id, besideDraft(id)].map((key) => registry.get(homeDrafts)[key]?.text)
  assert.deepEqual(words, ["首页的话", "助手的话", undefined])
  assert.deepEqual(registry.get(draftSettings)[there.id], { mode: "agent", model })
  await select(id)
  assert.deepEqual([tab().page, tab().beside], ["manuscript", undefined])
})

test("a waiting line beside the workshop goes once the card is saved, and is unsent again when it could not be", async () => {
  const chat = StoryId.make(90)
  const serve = globalThis.fetch
  const sent: string[] = []
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/chats") return Response.json([])
    if (!url.includes("/commands")) return serve(url)
    sent.push(url)
    return Response.json({ code: "no-model", message: "No model" }, { status: 409 })
  }) as typeof fetch
  try {
    await openChatTab(chat)
    await editCard(CardId.make("b"))
    registry.set(held, { id: chat, log: L.of<ChatTurn>(), revision: null, settings: {}, inherited: null })
    workshopDesk.flush = () => Promise.resolve(false)
    await sendLine(lineOf("等着的"))
    assert.deepEqual([sent.length, registry.get(lines)[chat]?.text], [0, "等着的"])
    dropLine(chat)
    const saved = Promise.withResolvers<boolean>()
    workshopDesk.flush = () => saved.promise
    const going = sendLine(lineOf("等着的"))
    assert.deepEqual([sent.length, registry.get(running)], [0, true])
    saved.resolve(true)
    await going
    assert.equal(sent.length, 1)
  } finally {
    delete workshopDesk.flush
    dropLine(chat)
    globalThis.fetch = serve
  }
})

test("first send survives a tab switch and never takes over the new tab", async () => {
  const serve = globalThis.fetch
  const first = Promise.withResolvers<Response>()
  const second = Promise.withResolvers<Response>()
  const created = StoryId.make(70)
  const waits = [first, second]
  const sent = Promise.withResolvers<void>()
  globalThis.fetch = (async (url: string) => {
    if (url === "/api/chats?answers=1") return waits.shift()!.promise
    if (url === "/api/chats") {
      sent.resolve()
      return Response.json([])
    }
    return serve(url)
  }) as typeof fetch
  try {
    await add("chat")
    const a = tab().id
    setDraftSettings(a, { mode: "agent" })
    void sendFirst({ text: "first" })
    await add("chat")
    const b = tab().id
    setDraftSettings(b, { mode: "agent" })
    void sendFirst({ text: "second" })
    await add()
    const current = tab()
    const restored = Promise.withResolvers<void>()
    const off = registry.subscribe(homeDrafts, (drafts) => {
      if (drafts[b]) restored.resolve()
    })
    second.resolve(Response.json({ code: "no-model", message: "No model" }, { status: 409 }))
    first.resolve(
      new Response(
        'event: run\ndata: {"runId":"first"}\n\nevent: created\ndata: {"conversation":70}\n\nevent: end\n\n',
      ),
    )
    await Promise.all([sent.promise, restored.promise])
    off()
    assert.equal(tab(), current)
    assert.equal(registry.get(tabs).list.find((t) => t.id === a)?.chat, created)
    assert.equal(registry.get(draftSettings)[a], undefined)
    assert.equal(registry.get(homeDrafts)[b]?.text, "second")
    assert.equal(registry.get(draftSettings)[b]?.mode, "agent")
    assert.equal(registry.get(held), null)
    assert.equal(registry.get(failure), null)
    setLine(created, lineOf("unsent"))
    registry.set(unread, new Set([created]))
    await remove(a)
    assert.equal(registry.get(lines)[created], undefined)
    assert.equal(registry.get(unread).has(created), false)
    for (let i = 0; i < CAP; i++) await add()
    assert.equal(registry.get(homeDrafts)[b], undefined)
    assert.equal(registry.get(draftSettings)[b], undefined)
  } finally {
    globalThis.fetch = serve
  }
})

test("switching tabs dispatches story, chat, card, and settings fetches concurrently before awaiting completion", async () => {
  const serve = globalThis.fetch
  const savedReading = { ...reading }
  const chatId = StoryId.make(91)
  const storyGate = Promise.withResolvers<void>()
  const chatGate = Promise.withResolvers<void>()
  const cardGate = Promise.withResolvers<void>()
  const settingsGate = Promise.withResolvers<void>()
  const started = new Set<string>()
  Object.assign(
    reading,
    createReading({
      openStory: async (id) => {
        started.add(`story:${id}`)
        await storyGate.promise
        return { current: id, stories: rows }
      },
      readNodes: async () => () =>
        registry.set(log, L.of({ nodes: [{ id: 0, parent: null }] as any, head: NodeId.make(0) })),
      readCard: async (id) => () => registry.set(card, { id: cardOf(id) } as CardView),
      attach: () => {},
      abandon: settle,
    }),
  )
  globalThis.fetch = (async (url: string) => {
    const path = String(url)
    if (path === `/api/chats/${chatId}`) {
      started.add("chat")
      await chatGate.promise
      return Response.json({
        chat: { id: chatId, title: "", busy: false, turns: 0, updated: 0, settings: {} },
        nodes: [],
        head: null,
        next: 1,
        revision: null,
        settings: {},
        inherited: null,
      })
    }
    if (path === "/api/cards/b") {
      started.add("card")
      await cardGate.promise
      return Response.json({ id: "b" })
    }
    if (path === "/api/providers") {
      started.add("settings")
      await settingsGate.promise
      return Response.json([])
    }
    if (path === "/api/models/names") return Response.json({ version: 1, names: {} })
    if (path === "/api/locals" || path === "/api/budget" || path === "/api/decision") return Response.json({})
    if (path === "/api/network/proxy") return Response.json(null)
    if (path.startsWith("/api/")) return Response.json([])
    return serve(url)
  }) as typeof fetch
  try {
    // Tab 1: home; Tab 2: story 1 (card "a") browsing card "b" in workshop with companion chat 91 and settings overlay
    registry.set(stories, { current: null, stories: rows })
    registry.set(card, null)
    const tab1 = { id: 901, story: null, card: null, chat: null, page: "home" as const, under: [] }
    const tab2 = {
      id: 902,
      story: StoryId.make(1),
      card: CardId.make("b"),
      chat: null,
      beside: chatId,
      page: "settings" as const,
      under: ["manuscript" as const],
      scroll: 240,
    }
    registry.set(tabs, { list: [tab1, tab2], active: tab1.id })
    const scrollBefore = restored.length
    const switching = select(tab2.id)
    // Wait a few microtasks so all concurrent fetches are initiated, without resolving ANY gate
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.deepEqual(
      ["story:1", "chat", "card", "settings"].filter((k) => started.has(k)),
      ["story:1", "chat", "card", "settings"],
      "story, chat, card, and settings requests must all be dispatched concurrently before any resolves",
    )
    assert.equal(restored.length, scrollBefore, "scroll must not restore before concurrent fetches finish")
    storyGate.resolve()
    chatGate.resolve()
    cardGate.resolve()
    settingsGate.resolve()
    await switching
    assert.equal(restored.at(-1), 240)
    assert.equal(registry.get(stories)?.current, 1)
    assert.equal(registry.get(held)?.id, chatId)
    assert.equal(registry.get(card)?.id, "b")
  } finally {
    Object.assign(reading, savedReading)
    globalThis.fetch = serve
  }
})

test("rapid A -> B -> C tab switches abort B immediately, start C without waiting, and never apply stale B state", async () => {
  const serve = globalThis.fetch
  const savedReading = { ...reading }
  const chatB = StoryId.make(92)
  const chatC = StoryId.make(93)
  const signalsB: AbortSignal[] = []
  const startedC = new Set<string>()
  const staleBGate = Promise.withResolvers<void>()
  Object.assign(
    reading,
    createReading({
      openStory: async (id, signal) => {
        if (id === 2) {
          if (signal) signalsB.push(signal)
          await staleBGate.promise
          return { current: id, stories: rows }
        }
        startedC.add(`story:${id}`)
        return { current: id, stories: rows }
      },
      readNodes: async (id, signal) => {
        if (id === 2) {
          if (signal) signalsB.push(signal)
          await staleBGate.promise
        }
        return () =>
          registry.set(log, L.of({ nodes: [{ id: Number(id), parent: null }] as any, head: NodeId.make(Number(id)) }))
      },
      readCard: async (id, signal) => {
        if (id === 2) {
          if (signal) signalsB.push(signal)
          await staleBGate.promise
        }
        return () => registry.set(card, { id: cardOf(id) } as CardView)
      },
      attach: () => {},
      abandon: settle,
    }),
  )
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url)
    const signal = init?.signal
    if (path === `/api/chats/${chatB}` || path === "/api/cards/c" || path === "/api/providers") {
      if (signal) signalsB.push(signal)
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
        if (signal?.aborted) return onAbort()
        signal?.addEventListener("abort", onAbort, { once: true })
        void staleBGate.promise.then(() => resolve(Response.json({ id: "stale" })))
      })
    }
    if (path === `/api/chats/${chatC}`) {
      startedC.add("chatC")
      return Response.json({
        chat: { id: chatC, title: "", busy: false, turns: 0, updated: 0, settings: {} },
        nodes: [],
        head: null,
        next: 1,
        revision: null,
        settings: {},
        inherited: null,
      })
    }
    if (path === "/api/cards/a") {
      startedC.add("cardA")
      return Response.json({ id: "a" })
    }
    if (path === "/api/models/names") return Response.json({ version: 1, names: {} })
    if (path === "/api/locals" || path === "/api/budget" || path === "/api/decision") return Response.json({})
    if (path === "/api/network/proxy") return Response.json(null)
    if (path.startsWith("/api/")) return Response.json([])
    return serve(url)
  }) as typeof fetch
  try {
    registry.set(stories, { current: null, stories: rows })
    registry.set(failure, null)
    const tabA = { id: 911, story: null, card: null, chat: null, page: "home" as const, under: [], scroll: 10 }
    const tabB = {
      id: 912,
      story: StoryId.make(2),
      card: CardId.make("c"),
      chat: null,
      beside: chatB,
      page: "settings" as const,
      under: ["manuscript" as const],
      scroll: 555,
    }
    const tabC = {
      id: 913,
      story: StoryId.make(1),
      card: CardId.make("a"),
      chat: null,
      beside: chatC,
      page: "manuscript" as const,
      under: [],
      scroll: 777,
    }
    registry.set(tabs, { list: [tabA, tabB, tabC], active: tabA.id })
    const scrollStart = restored.length

    // Start switching to B (all B fetches hang on staleBGate)
    const switchB = select(tabB.id)
    for (let i = 0; i < 5; i++) await Promise.resolve()
    assert.ok(signalsB.length >= 4, `expected B signals to be captured, got ${signalsB.length}`)
    assert.ok(signalsB.every((s) => !s.aborted))

    // Immediately switch to C without releasing staleBGate
    const switchC = select(tabC.id)
    assert.ok(
      signalsB.every((s) => s.aborted),
      "all of Tab B's AbortSignals must be aborted immediately upon selecting Tab C",
    )
    await switchC
    assert.deepEqual([...startedC].sort(), ["chatC", "story:1"], "Tab C must start and complete without waiting for B")
    assert.equal(registry.get(stories)?.current, 1)
    assert.equal(registry.get(log).head, 1)
    assert.equal(registry.get(card)?.id, "a")
    assert.equal(registry.get(held)?.id, chatC)
    assert.equal(registry.get(failure), null, "aborted Tab B chat request must not set failure atom")
    assert.deepEqual(restored.slice(scrollStart), [777], "only Tab C's scroll should be restored")

    // Now release staleBGate so B's reading promises finally resolve: stale state must never overwrite C
    staleBGate.resolve()
    await switchB
    assert.equal(registry.get(stories)?.current, 1)
    assert.equal(registry.get(log).head, 1)
    assert.equal(registry.get(card)?.id, "a")
    assert.equal(registry.get(held)?.id, chatC)
    assert.equal(registry.get(failure), null)
    assert.deepEqual(restored.slice(scrollStart), [777])
  } finally {
    Object.assign(reading, savedReading)
    globalThis.fetch = serve
  }
})

test("empty-story redirect fetches card before restoring scroll and own-card page inspects fresh log.nodes.size", async () => {
  const serve = globalThis.fetch
  const savedReading = { ...reading }
  const events: string[] = []
  let emptyNodes = true
  Object.assign(
    reading,
    createReading({
      openStory: async (id) => ({ current: id, stories: rows }),
      readNodes: async () => () =>
        registry.set(
          log,
          emptyNodes
            ? L.of({ nodes: [], head: null })
            : L.of({ nodes: [{ id: 1, parent: null }] as any, head: NodeId.make(1) }),
        ),
      readCard: async (id) => () =>
        registry.set(card, {
          id: cardOf(id),
          greetings: [{ name: "g", text: "hi" }],
          views: [],
        } as unknown as CardView),
      attach: () => {},
      abandon: settle,
    }),
  )
  const cardGate = Promise.withResolvers<void>()
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url)
    if (path === "/api/card") {
      events.push(`fetchCard:${new Headers(init?.headers).get("x-tavern-story")}`)
      await cardGate.promise
      return Response.json({ id: "a", greetings: [{ name: "g", text: "hi" }], views: [] })
    }
    if (path === "/api/cards/a") {
      events.push("fetchCardOf:a")
      return Response.json({ id: "a", greetings: [{ name: "g", text: "hi" }], views: [] })
    }
    return serve(url)
  }) as typeof fetch
  try {
    registry.set(stories, { current: null, stories: rows })
    const tabHome = { id: 921, story: null, card: null, chat: null, page: "home" as const, under: [] }
    const tabEmpty = {
      id: 922,
      story: StoryId.make(1),
      card: CardId.make("a"),
      chat: null,
      page: "reader" as const,
      under: [],
      scroll: 333,
    }
    const tabOwnCard = {
      id: 923,
      story: StoryId.make(3),
      card: CardId.make("a"),
      chat: null,
      page: "card" as const,
      under: [],
      scroll: 444,
    }
    registry.set(tabs, { list: [tabHome, tabEmpty, tabOwnCard], active: tabHome.id })
    const scrollStart = restored.length

    // Empty story on reader redirects to "card" and must await fetchTabCard before restoring scroll
    const p1 = select(tabEmpty.id)
    for (let i = 0; i < 10; i++) await Promise.resolve()
    assert.equal(activeOf(registry.get(tabs)).page, "card")
    assert.deepEqual(events, ["fetchCard:1"])
    assert.equal(restored.length, scrollStart, "scroll must wait for post-redirect fetchTabCard")
    cardGate.resolve()
    await p1
    assert.deepEqual(restored.slice(scrollStart), [333])

    // Non-empty story on its own card page evaluates cardAlone against fresh log.nodes.size (> 0 => fetchCardOf)
    emptyNodes = false
    await select(tabOwnCard.id)
    assert.deepEqual(events, ["fetchCard:1", "fetchCardOf:a"])
    assert.deepEqual(restored.slice(scrollStart), [333, 444])
  } finally {
    Object.assign(reading, savedReading)
    globalThis.fetch = serve
  }
})
