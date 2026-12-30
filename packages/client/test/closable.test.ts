import { test } from "vite-plus/test"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The system-back registry (src/back.ts) with no browser, so no history: `stepBack` goes straight to what is on top.
// A later registration is nearer the top and a closer with no steps is passed over; the page stack counts as many
// steps as closes reach its bottom and respects a page's close guard; a page over the reader is stepped out of before
// the edit under it is cancelled; on a phone the settings return from a record's detail to the list before closing,
// except on 路由 and under another page, and never on the desktop's two panes; an edit whose node has left the page
// (another version checked out above it, a draft written above it) is no step. The history side is the browser's
// (test/back.tsx).
import assert from "node:assert/strict"
import { createMemo, createRoot, flush } from "solid-js"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { Tab } from "../src/tab-state.ts"

// a phone to viewport.ts, which asks once as it loads: under 72rem, until `widen` tells it otherwise
let widen: ((now: { matches: boolean }) => void) | undefined
const media = (query: string) => ({
  matches: false,
  addEventListener: (_: string, heard: NonNullable<typeof widen>) => {
    if (query.includes("72rem")) widen = heard
  },
})
// a window that hears nothing else: viewport.ts may listen for more than the one query (a resize)
Object.assign(globalThis, { window: { matchMedia: media, addEventListener: () => {} } })
const rows = [{ id: StoryId.make(1), card: CardId.make("c1"), busy: null } as StoryRow]
globalThis.fetch = (async (url: string) => {
  const path = String(url)
  if (path === "/api/turn") return new Response(null, { status: 204 })
  if (path === "/api/card" || path.startsWith("/api/cards/")) return Response.json({ id: "c1" })
  if (path === "/api/nodes") return Response.json({ nodes: [{ id: 1, parent: null, turn: {} }], head: 1 })
  if (path.startsWith("/api/stories")) return Response.json({ current: 1, stories: rows })
  return Response.json([])
}) as typeof fetch

const { closable, stepBack } = await import("../src/back.ts")
const { close, guardClose, open, openStory, stepsOf } = await import("../src/pages.ts")
const { followed, moveTo, openSettings, pane, pickedAtom, pickSection, section, setPane } =
  await import("../src/settings-navigation.ts")
const { activeOf, page, tabs } = await import("../src/tab-state.ts")
const { draft, draftText, editing, log } = await import("../src/turn-state.ts")
const { editCloser } = await import("../src/reading-line.ts")
const { registry } = await import("../src/atom.ts")
const { stories } = await import("../src/library.ts")
const { wide } = await import("../src/viewport.ts")

const rest = () => new Promise((r) => setTimeout(r)) // a close's reads (the story back in the slots) answered
const at = () => activeOf(registry.get(tabs))
const put = (t: Omit<Tab, "id">) => registry.set(tabs, { list: [{ id: 1, ...t }], active: 1 })
registry.set(stories, { current: null, stories: rows })
test("a story opens on the reader", async () => {
  await openStory(StoryId.make(1))
  assert.equal(registry.get(page), "reader")
})

test("the page stack: `stepsOf` is the number of closes that reach the bottom", async () => {
  const prompt = { page: "prompt-tree", story: StoryId.make(1), card: CardId.make("c1") } as const
  const stacks: [steps: number, tab: Omit<Tab, "id">][] = [
    [0, { chat: null, story: StoryId.make(1), card: CardId.make("c1"), page: "reader", under: [] }],
    [0, { chat: null, story: null, card: null, page: "home", under: [] }],
    [1, { chat: null, story: StoryId.make(1), card: CardId.make("c1"), page: "settings", under: [] }],
    [
      3,
      { chat: null, story: StoryId.make(1), card: CardId.make("c1"), page: "prompt-tree", under: ["card", "settings"] },
    ],
    [2, { chat: null, story: StoryId.make(1), card: CardId.make("c1"), page: "manuscript", under: [prompt] }],
    [1, { chat: null, story: null, card: CardId.make("c1"), page: "card", under: ["home"] }],
    [2, { chat: null, story: null, card: CardId.make("c1"), page: "settings", under: ["home", "card"] }],
    // nothing under and no story, or one gone from the library: home is what every page is over
    [1, { chat: null, story: null, card: CardId.make("c1"), page: "card", under: [] }],
    [2, { chat: null, story: null, card: CardId.make("c1"), page: "timeline", under: ["card"] }],
    [1, { chat: null, story: StoryId.make(9), card: CardId.make("c1"), page: "timeline", under: [] }],
    [1, { chat: "draft", story: null, card: null, page: "workshop", under: [] }],
  ]
  for (const [steps, tab] of stacks) {
    put(tab)
    assert.equal(stepsOf(at()), steps, JSON.stringify(tab))
    for (let left = steps; left > 0; left--) {
      assert.equal(stepsOf(at()), left, `${JSON.stringify(tab)}, ${left} to go`)
      close()
      await rest()
    }
    assert.equal(stepsOf(at()), 0, `${JSON.stringify(tab)} at its bottom`)
    const bottom = registry.get(page)
    close()
    await rest()
    assert.deepEqual(registry.get(page), bottom, `${JSON.stringify(tab)}: a close at the bottom moves nothing`)
  }
  put({ chat: null, story: StoryId.make(1), card: CardId.make("c1"), page: "reader", under: [] })
  await openStory(StoryId.make(1)) // the story in the slots again (the home stacks let it go), so a close reads nothing anew
  assert.equal(registry.get(page), "reader")
  const offA = closable(fake("a", 2))
  const offB = closable(fake("b", 1))
  const offC = closable(fake("c", 0))
  for (let i = 0; i < 4; i++) stepBack()
  assert.deepEqual(order, ["b", "a", "a"], "the later registration first, then the earlier down to nothing")
  offA()
  offB()
  offC()
  const off = closable(fake("gone", 1))
  off()
  stepBack()
  assert.deepEqual(order, ["b", "a", "a"], "an unregistered closer is never called")
})

// the registry alone: the last one registered that has steps left takes the step
const order: string[] = []

const fake = (name: string, steps: number) => {
  let left = steps
  return { steps: () => left, close: () => void (left--, order.push(name)) }
}

test("with nothing open a step does nothing", () => {
  stepBack()
  assert.deepEqual([registry.get(page), registry.get(editing)], ["reader", null])
})

test("a page over the reader is stepped out of first; the edit under it is cancelled by the next step", async () => {
  registry.set(editing, NodeId.make(1))
  open("settings")
  stepBack()
  await rest()
  assert.deepEqual([registry.get(page), registry.get(editing)], ["reader", 1], "the page first, the edit kept")
  stepBack()
  assert.deepEqual([registry.get(page), registry.get(editing)], ["reader", null], "then the edit is cancelled")
  lineTo(2)
  registry.set(editing, NodeId.make(2))
  lineTo(3) // another version of turn 2 checked out: the editor on 2 is gone, `editing` is not
  stepBack()
  assert.equal(registry.get(editing), 2, "an edit off the reading line takes no step")
  lineTo(2)
  registry.set(draft, { parent: 1 } as never) // a sibling of turn 2 being written: the line is cut above it
  stepBack()
  assert.equal(registry.get(editing), 2, "nor does an edit under a draft's cut")
  registry.set(draft, null)
  stepBack()
  assert.equal(registry.get(editing), null, "back on the page, the edit is a step again")
})

// an edit whose node is not on the page is no step: the back would close nothing
const turn = (id: number, parent: number | null) => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  turn: {},
})

const lineTo = (head: number) =>
  registry.set(log, L.of({ nodes: [turn(1, null), turn(2, 1), turn(3, 1)], head: NodeId.make(head) }) as never)

test("the edit's step reads where a draft hangs, never its prose: a streamed frame wakes nothing (#248)", () => {
  registry.set(editing, NodeId.make(2))
  registry.set(draft, { parent: 2 } as never)
  registry.set(draftText, "")
  let runs = 0
  const [steps, dispose] = createRoot((dispose) => {
    const steps = createMemo(() => (runs++, editCloser.steps()))
    return [steps, dispose] as const
  })
  flush()
  assert.equal(steps(), 1)
  const asked = runs
  for (const s of ["山", "川", "异", "域"]) {
    registry.update(draftText, (t) => t + s)
    flush()
  }
  assert.deepEqual([steps(), runs], [1, asked], "four frames streamed, the step not asked again")
  registry.set(draft, { parent: 1 } as never) // a draft under turn 1: the edit on 2 is cut off the page
  flush()
  assert.deepEqual([steps(), runs > asked], [0, true])
  dispose()
  registry.set(draft, null)
  registry.set(draftText, "")
  registry.set(editing, null)
})

test("a phone's settings: a record's detail returns to the list, then the page closes", async () => {
  lineTo(1)
  // a phone's settings: a record's detail returns to the list, then the page closes
  assert.equal(wide(), false)
  open("settings")
  registry.set(section, "providers")
  setPane("detail")
  stepBack()
  flush()
  assert.deepEqual([registry.get(page), pane()], ["settings", "list"], "detail to list, the settings still open")
  stepBack()
  await rest()
  assert.equal(registry.get(page), "reader", "then the settings close")
})

test("a link followed inside the settings is a step back to the record it was followed from", async () => {
  const shown = () => [registry.get(section), pane(), registry.get(pickedAtom)[registry.get(section)]]
  const back = () => (stepBack(), flush())
  openSettings("agents", "builtin:author")
  flush()
  moveTo("mcp")
  flush()
  assert.deepEqual(shown().slice(0, 2), ["mcp", "list"])
  assert.equal(followed(), true)
  registry.update(pickedAtom, (p) => ({ ...p, mcp: "studio" }))
  setPane("detail")
  flush()
  assert.equal(followed(), false, "over the list it opened, back is to the list")
  moveTo("templates", "hat")
  flush()
  back()
  assert.deepEqual(shown(), ["mcp", "detail", "studio"])
  back()
  assert.deepEqual(shown().slice(0, 2), ["mcp", "list"])
  back()
  assert.deepEqual(shown(), ["agents", "detail", "builtin:author"])
  back()
  assert.deepEqual(shown().slice(0, 2), ["agents", "list"])
  stepBack()
  await rest()
  assert.equal(registry.get(page), "reader", "then to where the settings were opened from")

  openSettings("agents", "builtin:author")
  moveTo("templates", "hat")
  flush()
  pickSection("providers")
  flush()
  assert.equal(followed(), false, "a section picked in the navigation is no link")
  openSettings("general")
  flush()
  stepBack()
  await rest()
  assert.equal(registry.get(page), "reader", "and a way in from outside starts afresh")
})

test("通用 is one pane: nothing to return to", async () => {
  open("settings")
  registry.set(section, "general")
  setPane("detail")
  stepBack()
  await rest()
  assert.equal(registry.get(page), "reader", "通用 closes in one step")
})

test("under another page the detail is not on top: the page over it, the detail, the settings", async () => {
  registry.set(section, "providers")
  open("settings")
  setPane("detail")
  open("prompt-tree")
  stepBack()
  flush()
  assert.deepEqual([registry.get(page), pane()], ["settings", "detail"], "the page over the settings first")
  stepBack()
  flush()
  assert.deepEqual([registry.get(page), pane()], ["settings", "list"])
  stepBack()
  await rest()
  assert.equal(registry.get(page), "reader")
})

test("the desktop shows both panes: a detail is no step of its own", async () => {
  assert.ok(widen, "viewport.ts listens for the width")
  widen({ matches: true })
  flush()
  assert.equal(wide(), true)
  open("settings")
  setPane("detail")
  stepBack()
  await rest()
  assert.deepEqual([registry.get(page), pane()], ["reader", "detail"], "wide: one step closes the settings")
  widen({ matches: false })
  setPane("list")
  flush()
  open("settings")
  let lets = false
  const unguard = guardClose("settings", () => {
    guarded++
    return Promise.resolve(lets)
  })
  stepBack()
  await rest()
  assert.deepEqual([guarded, registry.get(page)], [1, "settings"], "the guard keeps its page")
  lets = true
  stepBack()
  assert.equal(registry.get(page), "settings", "and is waited for")
  await rest()
  assert.deepEqual([guarded, registry.get(page)], [2, "reader"], "the page closes once it lets go")
  open("settings")
  unguard()
  stepBack()
  await rest()
  assert.equal(registry.get(page), "reader")
})

// a page's close guard takes the step in place of close (the workshop saves first)
let guarded = 0
