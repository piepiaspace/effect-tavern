// The native reader draws a run's prose at reading speed (reveal.ts) while the store has it whole: whole units a frame,
// CJK closing punctuation kept with its character, one unit on waking after a pause, idle when caught up; a node that
// lands first waits under the draft until it is drawn and its last units have blurred in; a covered reader draws all on
// its next frame, a hidden page at once. A run that ends with nothing landed leaves the head it began over as it is.
import { test } from "vite-plus/test"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import assert from "node:assert/strict"
import { timelineNode as node } from "./fixtures.ts"
import { apply, dismiss } from "../src/story-events.ts"
import { drawAtOnce, revealing, setReaderCovered, shownDraft } from "../src/reveal.ts"
import { draft, draftText, log, openStreams, stage } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"

let frames: (() => void)[] = []
;(globalThis as any).requestAnimationFrame = (f: () => void) => frames.push(f)
;(globalThis as any).cancelAnimationFrame = () => void (frames = [])
let clock = 0
Object.defineProperty(performance, "now", { value: () => clock }) // the reader paces by wall time; the test owns it
const tick = () => {
  registry.get(shownDraft) // the store's writes so far reach the reader
  clock += 16
  const fs = frames
  frames = []
  fs.forEach((f) => f())
  registry.get(shownDraft) // the reader's frame read: what it drew lands
}
const shown = () => registry.get(shownDraft)?.text
const open = (parent: number) =>
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(parent), input: { text: "go" }, text: "" },
  })

registry.set(log, L.of({ nodes: [node(1, null, "root")], head: NodeId.make(1) }))

test("prose is drawn a unit a frame behind the store, and the loop parks when caught up", () => {
  open(1)
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "he" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "llo world" } })
  assert.equal(registry.get(draftText), "hello world", "the store has it whole")
  assert.equal(shown(), "", "the reader has drawn nothing before its frame")
  tick()
  assert.equal(shown(), "hello", "the first frame draws one whole unit, however much piled up")
  let n = 0
  while (shown() !== "hello world" && n++ < 120) tick()
  assert.equal(shown(), "hello world")
  tick()
  assert.equal(frames.length, 0, "idle once drawn")
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "!" } })
  registry.get(shownDraft)
  assert.ok(frames.length > 0, "a new delta wakes it")
  while (frames.length) tick()
  assert.equal(shown(), "hello world!")
})

test("CJK closing punctuation stays with its character, and waking after a pause draws one unit", () => {
  apply({ kind: "change", revision: "r.1", head: NodeId.make(2), node: node(2, 1, "hello world!") })
  while (frames.length) tick()
  open(2)
  apply({ kind: "delta", part: { type: "text-delta", id: "u1", text: "好。" } })
  tick()
  assert.equal(shown(), "好。")
  clock += 300
  apply({ kind: "delta", part: { type: "text-delta", id: "u2", text: "风吹过长廊，灯影摇晃不定，远处传来脚步声。" } })
  tick()
  assert.equal(shown(), "好。风", "one unit, not a burst")
})

test("a node landed before its prose is drawn waits under the draft, then takes its place", () => {
  const full = "好。风吹过长廊，灯影摇晃不定，远处传来脚步声。"
  registry.set(openStreams, 1)
  apply({ kind: "change", revision: "r.1", head: NodeId.make(3), node: node(3, 2, full) })
  apply({ kind: "stage", phase: "record" })
  assert.equal(registry.get(draft), null, "the store: landed")
  assert.equal(registry.get(stage), "record", "the store: on to record")
  assert.equal(registry.get(revealing), true, "the reader: still writing")
  let steps = 0
  while (shown() !== full && steps++ < 40) tick()
  assert.equal(shown(), full)
  assert.ok(steps <= 25, `the rest drains within ~0.3s (took ${steps} frames)`)
  assert.notEqual(registry.get(shownDraft), null, "and blurs in before the node takes its place")
  let settle = 0
  while (frames.length && settle++ < 40) tick()
  assert.equal(registry.get(shownDraft), null)
  assert.equal(registry.get(revealing), false)
})

test("a covered reader and a hidden page draw at once", () => {
  registry.set(openStreams, 0)
  apply({ kind: "streamEnd" })
  open(3)
  apply({ kind: "delta", part: { type: "text-delta", id: "c1", text: "一二三" } })
  assert.equal(shown(), "")
  setReaderCovered(true)
  tick()
  assert.equal(shown(), "一二三", "covered: its next frame draws all")
  apply({ kind: "delta", part: { type: "text-delta", id: "c2", text: "四五" } })
  tick()
  assert.equal(shown(), "一二三四五")
  setReaderCovered(false)
  apply({ kind: "delta", part: { type: "text-delta", id: "c3", text: "六" } })
  assert.equal(shown(), "一二三四五")
  drawAtOnce() // the page went hidden
  assert.equal(shown(), "一二三四五六")
  apply({ kind: "change", revision: "r.1", head: NodeId.make(4), node: node(4, 3, "一二三四五六") })
  tick()
  assert.equal(registry.get(shownDraft), null, "drawn: the node takes its place on the next frame")
  apply({ kind: "streamEnd" })
})

test("a swipe withdrawn before its node, or failed and dismissed, leaves the reply it began over still", () => {
  // the head is 4 under 3 (above): a swipe of it streams under 3, the page hidden while it looks up
  const swipe = () => {
    apply({
      kind: "attach",
      runId: null,
      phase: "lookup",
      draft: { parent: NodeId.make(3), input: { text: "go" }, text: "" },
    })
    tick()
    drawAtOnce()
  }
  swipe()
  apply({ kind: "streamEnd" }) // withdrawn: nothing of the run was written
  tick()
  assert.deepEqual([registry.get(shownDraft), frames.length], [null, 0], "withdrawn")
  swipe()
  apply({ kind: "error", message: "no model" })
  apply({ kind: "streamEnd" })
  tick()
  dismiss()
  tick()
  assert.deepEqual([registry.get(shownDraft), frames.length], [null, 0], "failed and dismissed")
  assert.equal(registry.get(log).head, NodeId.make(4))
})
