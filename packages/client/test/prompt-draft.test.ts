// What a composer's box holds apart from its look (#369): which pastes and files become texts of their own, what `@`
// lists and in what order, the one line that waits for a turn, and what the device brings back after a reload.
import assert from "node:assert/strict"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { PromptRef, TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import { afterEach, beforeEach, test, vi } from "vite-plus/test"
import { registry } from "../src/atom.ts"
import { dropLine, lines, queued, refuseLine, setLine, setQueued, takeNext } from "../src/chat-lines.ts"
import { emptyDraft, joinDrafts } from "../src/composition.ts"
import { restoreDrafts } from "../src/draft-store.ts"
import { type ChatDraft, draftOf, emptyChatDraft, inputOf, lineOf } from "../src/prompt-draft.ts"
import { matching } from "../src/prompt-refs.ts"
import { isLongPaste, isQuote, joinTexts, pasted, quoted, readTextFile, titleOf } from "../src/text-attachments.ts"
import { token } from "./fixtures.ts"

const text = (name: string, words = name): TextAttachment => ({ name, mediaType: "text/plain", text: words })
const id = StoryId.make(7)
const store = new Map<string, string>()
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
  removeItem: (key: string) => void store.delete(key),
})
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  dropLine(id)
  vi.useRealTimers()
})

test("a paste over a thousand characters or twenty lines is a text of its own", () => {
  assert.deepEqual(
    ["雨".repeat(1000), "雨".repeat(1001), "a\n".repeat(19) + "a", "a\r\n".repeat(20) + "a"].map(isLongPaste),
    [false, true, false, true],
  )
})

test("texts are named apart, quotes told from pastes, and each called by its first words or its file", () => {
  const one = pasted([], "\n第一行\r\n第二行")
  const two = pasted([one], "again")
  const quote = quoted([one, two], "灯塔亮着")
  assert.deepEqual([one.name, two.name, quote.name], ["pasted.txt", "pasted-2.txt", "quote.txt"])
  assert.deepEqual([one, two, quote].map(isQuote), [false, false, true])
  assert.deepEqual([one, quote, text("old-card.yaml", "id: x")].map(titleOf), ["第一行", "灯塔亮着", "old-card.yaml"])
  assert.equal(one.text, "\n第一行\n第二行")
  assert.deepEqual(
    joinTexts([one, two, quote], [text("pasted.txt"), text("late.txt")]).map((a) => a.name),
    ["pasted.txt", "pasted-2.txt", "quote.txt", "pasted-3.txt", "late.txt"],
  )
})

test("a file is read as UTF-8 text by its kind, and anything else refused", async () => {
  assert.deepEqual(await readTextFile(new File(["id: 旧卡\r\n"], "Old.YML")), {
    name: "Old.YML",
    mediaType: "text/yaml",
    text: "id: 旧卡\n",
  })
  for (const bytes of [new Uint8Array([0xff, 0xfe, 0x41]), new Uint8Array([0x61, 0, 0x62])])
    assert.deepEqual(await readTextFile(new File([bytes], "a.txt")), { refused: "composer.fileNotText" })
})

test("@ lists what is in view first, then kind by kind, a name's beginning before its middle", () => {
  const ref = (kind: PromptRef["kind"], refId: string, label: string): PromptRef => ({ kind, id: refId, label })
  const all = [
    ref("doc", "guide", "雨具手册"),
    ref("card", "a", "夜雨"),
    ref("card", "b", "雨巷"),
    ref("card", "c", "听雨"),
    ref("hat", "h", "晴天"),
  ]
  assert.deepEqual(
    matching(all, "雨", "c").map((r) => r.id),
    ["c", "b", "a", "guide"],
  )
  assert.deepEqual(
    matching(all, "", null).map((r) => r.id),
    ["a", "b", "c", "h", "guide"],
  )
})

test("a turn's input and the box's draft are the same thing both ways, nothing empty sent", () => {
  assert.deepEqual(inputOf(lineOf("去码头")), { text: "去码头" })
  const input = { text: "", attachments: [text("a.txt")], refs: [{ kind: "card", id: "a", label: "夜雨" }] as const }
  assert.deepEqual(inputOf(draftOf(input)), input)
})

test("one line waits: taken once when its turn lands whole, parked when it does not", () => {
  setQueued(id, { line: lineOf("下一句"), parked: false })
  assert.equal(takeNext(id, true)?.text, "下一句")
  assert.equal(takeNext(id, true), null)
  setQueued(id, { line: lineOf("下一句"), parked: false })
  assert.equal(takeNext(id, false), null)
  assert.equal(registry.get(queued)[id]?.parked, true)
  assert.equal(takeNext(id, true), null) // parked: only the player sends it now
  setQueued(id, null)
  // a refused line goes back into an empty box, and beside other words into the slot
  refuseLine(id, { line: lineOf("没发出去"), revising: null })
  assert.equal(registry.get(lines)[id]?.text, "没发出去")
  refuseLine(id, { line: lineOf("又一句"), revising: null })
  assert.deepEqual(
    [registry.get(lines)[id]?.text, registry.get(queued)[id]],
    ["没发出去", { line: lineOf("又一句"), parked: true }],
  )
})

test("a waiting story line taken back stands before what was typed since, everything of both kept", () => {
  const was = { ...emptyDraft(), text: "先", invocations: [token("pack:a")], attachments: [text("a.txt")] }
  const now = { ...emptyDraft(), text: "后", note: "轻一点", noteOpen: true, invocations: [token("pack:a")] }
  assert.deepEqual(joinDrafts(was, now), {
    text: "先\n\n后",
    note: "轻一点",
    noteOpen: true,
    invocations: [token("pack:a")],
    attachments: [text("a.txt")],
  })
})

test("a reload brings back the box and its waiting line, which then waits for the player", () => {
  restoreDrafts() // a first page: nothing kept, every change from here on is
  const line = { ...emptyChatDraft, text: "写到一半", attachments: [text("a.txt", "潮汐")] }
  setLine(id, line)
  setQueued(id, { line: lineOf("下一句"), parked: false })
  registry.get(lines) // the change is told before the clock moves
  vi.advanceTimersByTime(400)
  const kept = store.get("drafts")!
  dropLine(id)
  registry.get(lines)
  vi.advanceTimersByTime(400)
  assert.equal(store.has("drafts"), false)
  store.set("drafts", kept)
  restoreDrafts() // the next page
  assert.deepEqual(
    [registry.get(lines)[id], registry.get(queued)[id]],
    [line, { line: lineOf("下一句"), parked: true }],
  )
})

test("the words outlast their attached texts: past the room for them, on a full device, and a week on", () => {
  restoreDrafts()
  const other = StoryId.make(8)
  const line = (words: string, held: string) => ({ ...lineOf(words), attachments: [text("a.txt", held)] })
  const written = () => {
    registry.get(lines)
    vi.advanceTimersByTime(400)
    return new Map((JSON.parse(store.get("drafts")!) as [string, { box: ChatDraft }][]).map(([k, v]) => [k, v.box]))
  }
  setLine(id, line("旧的", "潮".repeat(1_500_000)))
  written()
  setLine(other, line("新的", "汐".repeat(1_500_000)))
  const kept = written()
  assert.deepEqual(kept.get(`chat/${id}`), lineOf("旧的"))
  assert.equal(kept.get(`chat/${other}`)?.attachments.length, 1)

  const setItem = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
    if (value.length > 1_000) throw new Error("QuotaExceededError")
    store.set(key, value)
  })
  setLine(other, line("改过", "汐".repeat(1_500_000)))
  assert.deepEqual(written().get(`chat/${other}`), lineOf("改过"))
  setItem.mockRestore()

  dropLine(other)
  setLine(id, line("写到一半", "潮汐"))
  written()
  const [saved, at] = [store.get("drafts")!, Date.now()]
  for (const [days, texts] of [
    [6, 1],
    [8, 0],
  ]) {
    dropLine(id)
    store.set("drafts", saved)
    restoreDrafts(at + days * 86_400_000)
    assert.deepEqual([registry.get(lines)[id]?.text, registry.get(lines)[id]?.attachments.length], ["写到一半", texts])
  }
})
