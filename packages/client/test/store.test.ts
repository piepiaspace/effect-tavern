import { test } from "vite-plus/test"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { CLOCKED } from "./settle.ts"
import { emptyDraft } from "../src/composition.ts"
import { timelineNode as node } from "./fixtures.ts"
// The reducer on a scripted event sequence: path follows head, a draft grows by frames and starts over on the rewrite,
// a change event lands it and moves head.
import * as L from "@effect-tavern/runtime/src/log.ts"
import { captureArtifact, expectNoDiagnostics } from "@solidjs/diagnostics"
import assert from "node:assert/strict"
import {
  flushHiddenProse,
  setReaderCovered,
  apply,
  draft,
  log,
  path,
  registry,
  stage,
  working,
  openStreams,
  composition,
  error,
} from "../src/store.ts"

let frames: (() => void)[] = []
;(globalThis as any).requestAnimationFrame = (f: () => void) => frames.push(f)
;(globalThis as any).cancelAnimationFrame = () => void (frames = [])
let clock = 0
Object.defineProperty(performance, "now", { value: () => clock }) // the playout loop paces by wall time; the test owns the clock
const tick = () => {
  clock += 16
  const fs = frames
  frames = []
  fs.forEach((f) => f())
}
registry.set(log, L.of({ nodes: [node(0, null, "root"), node(1, 0, "a"), node(2, 0, "b")], head: NodeId.make(2) }))
test("the path runs to head and follows a checkout", () => {
  assert.deepEqual(
    registry.get(path).map((n) => n.id),
    [0, 2],
  ) // the line runs to head
  apply({ kind: "change", head: NodeId.make(1) }) // a checkout's reply
  assert.deepEqual(
    registry.get(path).map((n) => n.id),
    [0, 1],
  )
  registry.set(draft, { parent: NodeId.make(1), input: { text: "x" }, text: "" })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "reasoning-delta", id: "r0", text: "hmm" } })
  assert.equal(registry.get(draft)!.thinking, true) // reasoning distinguishes thinking from waiting before prose arrives
  apply({ kind: "change", head: NodeId.make(2) }) // a checkout while the turn streams: head moves, the draft stays
  assert.deepEqual([registry.get(log).head, registry.get(draft)?.parent], [2, 1])
  apply({ kind: "change", head: NodeId.make(1) })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "he" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "llo" } })
  assert.equal(registry.get(draft)!.text, "") // nothing until the frame
  tick()
  assert.equal(registry.get(draft)!.text, "h") // the first frame reveals one grapheme, however much piled up
  assert.equal(registry.get(draft)!.thinking, undefined) // prose started: thinking clears
  while (registry.get(draft)!.text !== "hello" && n++ < 120) tick()
  assert.equal(registry.get(draft)!.text, "hello") // the rest plays out at the stream's rate, well within two seconds
})

let n = 0

test("a narrate with no target is a continuation (prefill resume); a rewrite names the version it stands in for", () => {
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "!" } })
  while (registry.get(draft)!.text !== "hello!" && n++ < 200) tick()
  assert.deepEqual([registry.get(draft)!.text, registry.get(draft)!.prev], ["hello!", undefined])
  // the first draft lands, check judges it, and the rewrite opens beside it with its prose greyed
  apply({ kind: "change", node: node(3, 1, "hello!"), head: NodeId.make(3) })
  apply({ kind: "stage", phase: "check" })
  apply({
    kind: "stage",
    phase: "narrate",
    draft: { parent: NodeId.make(1), input: { text: "x" }, replace: NodeId.make(3) },
  })
  n = 0
  while (registry.get(draft)?.prev !== "hello!" && n++ < 200) tick()
  assert.deepEqual([registry.get(draft)!.text, registry.get(draft)!.prev], ["", "hello!"])
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "again" } })
  apply({ kind: "change", node: node(4, 1, "again"), head: NodeId.make(4) })
  assert.notEqual(registry.get(draft), null) // the node waits behind the queued graphemes
  n = 0
  while (registry.get(draft) !== null && n++ < 120) tick()
  assert.equal(registry.get(draft), null)
  assert.equal(registry.get(log).nodes.size, 5)
  assert.deepEqual(
    registry.get(path).map((n) => n.id),
    [0, 1, 4],
  )
  tick() // a frame left over from before the node must not resurrect a draft
  assert.equal(registry.get(draft), null)
})

test("A stage that arrives while graphemes are still queued waits behind them", async () => {
  // A stage that arrives while graphemes are still queued waits behind them (the cursor and the Record slot never
  // overtake the prose); the rewrite waits too, so the whole first draft greys; the calls file under the node.
  registry.set(draft, { parent: NodeId.make(4), input: { text: "y" }, text: "" })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "slow words" } })
  apply({ kind: "change", node: node(5, 4, "slow words"), head: NodeId.make(5) })
  apply({ kind: "stage", phase: "check" })
  tick()
  assert.equal(registry.get(stage), "narrate")
  apply({
    kind: "stage",
    phase: "narrate",
    draft: { parent: NodeId.make(4), input: { text: "y" }, replace: NodeId.make(5) },
  })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "second" } })
  apply({ kind: "change", node: node(6, 4, "second"), head: NodeId.make(6) })
  n = 0
  while (registry.get(draft)?.prev !== "slow words" && n++ < 200) tick()
  assert.deepEqual([registry.get(draft)!.prev, registry.get(stage)], ["slow words", "narrate"])
  while (registry.get(draft) !== null && n++ < 400) tick()
  assert.deepEqual([registry.get(draft), registry.get(log).head], [null, 6])
  const { artifact } = await captureArtifact(
    () => {
      registry.set(draft, { parent: null, input: { text: "saved input" }, text: "saved prose", fresh: true })
      registry.set(composition, emptyDraft())
      const pending = node(99, null, "saved prose")
      registry.set(openStreams, 1)
      apply({ kind: "change", node: pending, head: NodeId.make(99) })
      while (frames.length) tick()
      assert.equal(registry.get(draft), null)
      assert.equal(registry.get(working), true)
      apply({ kind: "stage", phase: "record" })
      assert.equal(registry.get(stage), "record")
      apply({
        kind: "change",
        node: { ...pending, stages: { record: { status: "committed" } } },
        head: NodeId.make(99),
      })
      assert.equal(registry.get(working), true)
      assert.equal(registry.get(stage), "record")
      registry.set(openStreams, 0)
      apply({ kind: "streamEnd" })
      assert.equal(registry.get(stage), null)
      assert.equal(registry.get(working), false)
      apply({ kind: "change", node: { ...pending, stages: { record: { status: "failed" } } }, head: NodeId.make(99) })
      apply({ kind: "error", message: "record failed" })
      assert.equal(registry.get(working), false)
      assert.equal(registry.get(composition).text, "") // persisted prose never returns its input to the composer
      assert.equal(registry.get(log).nodes.get(NodeId.make(99))!.stages?.record?.status, "failed")
      assert.deepEqual(registry.get(error), { message: "record failed", phase: "record" })
    },
    { scenario: "saved-prose-settlement-failure" },
  )
  expectNoDiagnostics(artifact, { allow: [...CLOCKED] })
})

test("An ancestor correction replaces descendant presentation projections for every attached client", () => {
  const updated = { ...node(100, 99, "child"), heading: "new heading" }
  apply({ kind: "change", node: node(100, 99, "child"), head: NodeId.make(100) })
  apply({ kind: "change", node: node(99, null, "parent"), updated: [updated], head: NodeId.make(100) })
  assert.equal(registry.get(log).nodes.get(NodeId.make(100))?.heading, "new heading")
})

test("Record finishes while the prose is still playing out (a backgrounded tab): the commit waits behind the node", () => {
  // Record finishes while the prose is still playing out (a backgrounded tab): the commit waits behind the node, not dropped.
  registry.set(draft, { parent: NodeId.make(100), input: { text: "late" }, text: "", fresh: true })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "a long tail of prose" } })
  const late = node(101, 100, "a long tail of prose")
  apply({ kind: "change", node: late, head: NodeId.make(101) })
  apply({ kind: "stage", phase: "record" })
  apply({ kind: "change", node: { ...late, stages: { record: { status: "committed" } } }, head: NodeId.make(101) })
  n = 0
  while (frames.length && n++ < 400) tick()
  assert.equal(registry.get(log).nodes.get(NodeId.make(101))!.stages?.record?.status, "committed")
  assert.equal(registry.get(working), false)
})

test("a hidden page shows streamed text at once", () => {
  const page = { hidden: false }
  Object.defineProperty(globalThis, "document", { value: page, configurable: true })
  apply({ kind: "attach", phase: "narrate", draft: { parent: NodeId.make(1), input: { text: "go" }, text: "" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "a", text: "甲" } })
  page.hidden = true
  flushHiddenProse()
  assert.equal(registry.get(draft)?.text, "甲")
  apply({ kind: "delta", part: { type: "text-delta", id: "b", text: "丙" } })
  assert.equal(registry.get(draft)?.text, "甲丙")
  const latestContext = { fields: {}, world: {} }
  apply({ kind: "change", head: NodeId.make(11), node: { ...node(11, 1, "甲丙"), latestContext } })
  apply({ kind: "change", head: NodeId.make(12), node: { ...node(12, 11, "次"), latestContext } })
  apply({ kind: "streamEnd" })
  assert.equal(registry.get(working), false)
  assert.equal(registry.get(log).nodes.get(NodeId.make(11))?.latestContext, undefined)
  assert.deepEqual(registry.get(log).nodes.get(NodeId.make(12))?.latestContext, latestContext)

  page.hidden = false
  apply({ kind: "attach", phase: "narrate", draft: { parent: NodeId.make(12), input: { text: "go" }, text: "" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "a", text: "甲乙" } })
  page.hidden = true
  flushHiddenProse()
  page.hidden = false
  apply({ kind: "delta", part: { type: "text-delta", id: "b", text: "丙" } })
  tick()
  assert.equal(registry.get(draft)?.text, "甲乙丙")
  assert.equal(
    frames.length,
    0,
    "the foreground narrator parks idle when the queue drains instead of spinning 60fps rAF",
  )
  apply({ kind: "delta", part: { type: "text-delta", id: "c", text: "丁" } })
  assert.ok(frames.length > 0, "a new delta restarts the foreground narrator loop")
  while (frames.length) tick()
  assert.equal(registry.get(draft)?.text, "甲乙丙丁")
  Reflect.deleteProperty(globalThis, "document")
})

test("A dynamic passage narrates after its parent lands", () => {
  // A dynamic passage narrates after its parent lands. Its skip and stream end must take effect before another frame.
  apply({ kind: "attach", phase: "narrate", draft: null })
  apply({ kind: "delta", part: { type: "text-delta", id: "p", text: "尚未落地的过场" } })
  apply({
    kind: "change",
    head: NodeId.make(12),
    node: { ...node(12, 11, "次"), stages: { passage: { status: "skipped" } } },
  })
  apply({ kind: "streamEnd" })
  assert.equal(registry.get(log).nodes.get(NodeId.make(12))?.stages?.passage?.status, "skipped")
  assert.equal(registry.get(working), false)
  assert.equal(frames.length, 0)
})

test("a covered reader suspends 60fps grapheme playout and flushes deltas directly", () => {
  apply({ kind: "attach", phase: "narrate", draft: { parent: NodeId.make(12), input: { text: "go" }, text: "" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "c1", text: "一二三" } })
  assert.equal(registry.get(draft)?.text, "")
  assert.ok(frames.length > 0)
  setReaderCovered(true)
  assert.equal(registry.get(draft)?.text, "一二三")
  assert.equal(frames.length, 0)
  apply({ kind: "delta", part: { type: "text-delta", id: "c2", text: "四五" } })
  assert.equal(registry.get(draft)?.text, "一二三四五")
  assert.equal(frames.length, 0)
  setReaderCovered(false)
  apply({ kind: "delta", part: { type: "text-delta", id: "c3", text: "六" } })
  assert.ok(frames.length > 0)
  while (registry.get(draft)?.text !== "一二三四五六" && frames.length) tick()
  assert.equal(registry.get(draft)?.text, "一二三四五六")
  apply({ kind: "streamEnd" })
})
