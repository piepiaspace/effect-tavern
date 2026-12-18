import { test } from "vite-plus/test"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { CLOCKED } from "./clocked.ts"
import { emptyDraft, composition } from "../src/composition.ts"
import { timelineNode as node } from "./fixtures.ts"
// The reducer follows checkout, plays streamed prose by frame, and lands each change under its own parent.
import * as L from "@effect-tavern/runtime/src/log.ts"
import { captureArtifact, expectNoDiagnostics } from "@solidjs/diagnostics"
import assert from "node:assert/strict"
import { flushHiddenProse, setReaderCovered, apply } from "../src/playout.ts"
import { draft, log, stage, working, openStreams, error } from "../src/turn-state.ts"
import { path } from "../src/reading-line.ts"
import { registry } from "../src/atom.ts"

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
  apply({ kind: "change", revision: "r.1", head: NodeId.make(1) }) // a checkout's reply
  assert.deepEqual(
    registry.get(path).map((n) => n.id),
    [0, 1],
  )
  registry.set(draft, { parent: NodeId.make(1), input: { text: "x" }, text: "" })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "reasoning-delta", id: "r0", text: "hmm" } })
  assert.equal(registry.get(draft)!.thinking, true) // reasoning distinguishes thinking from waiting before prose arrives
  apply({ kind: "change", revision: "r.1", head: NodeId.make(2) }) // a checkout while the turn streams: head moves, the draft stays
  assert.deepEqual([registry.get(log).head, registry.get(draft)?.parent], [2, 1])
  apply({ kind: "change", revision: "r.1", head: NodeId.make(1) })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "he" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "llo" } })
  assert.equal(registry.get(draft)!.text, "") // nothing until the frame
  tick()
  assert.equal(registry.get(draft)!.text, "hello") // the first frame reveals one whole unit, however much piled up
  assert.equal(registry.get(draft)!.thinking, undefined) // prose started: thinking clears
  while (registry.get(draft)!.text !== "hello" && n++ < 120) tick()
  assert.equal(registry.get(draft)!.text, "hello") // the rest plays out at the stream's rate, well within two seconds
})

let n = 0

test("a narrate without a target resumes the same prose and a passage starts beneath its parent", () => {
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "!" } })
  while (registry.get(draft)!.text !== "hello!" && n++ < 200) tick()
  assert.equal(registry.get(draft)!.text, "hello!")
  apply({ kind: "change", revision: "r.1", node: node(3, 1, "hello!"), head: NodeId.make(3) })
  apply({ kind: "stage", phase: "narrate", draft: { parent: NodeId.make(3), input: { text: "" } } })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "again" } })
  apply({ kind: "change", revision: "r.1", node: node(4, 3, "again"), head: NodeId.make(4) })
  assert.notEqual(registry.get(draft), null) // the node waits behind the queued graphemes
  n = 0
  while (registry.get(draft) !== null && n++ < 120) tick()
  assert.equal(registry.get(draft), null)
  assert.equal(registry.get(log).nodes.size, 5)
  assert.deepEqual(
    registry.get(path).map((n) => n.id),
    [0, 1, 3, 4],
  )
  tick() // a frame left over from before the node must not resurrect a draft
  assert.equal(registry.get(draft), null)
})

test("A stage that arrives while graphemes are still queued waits behind them", async () => {
  // The record indicator waits until the queued prose has finished playing.
  registry.set(draft, { parent: NodeId.make(4), input: { text: "y" }, text: "" })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "slow words" } })
  apply({ kind: "change", revision: "r.1", node: node(5, 4, "slow words"), head: NodeId.make(5) })
  apply({ kind: "stage", phase: "record" })
  tick()
  assert.equal(registry.get(stage), "narrate")
  n = 0
  while (registry.get(draft) !== null && n++ < 200) tick()
  assert.deepEqual([registry.get(draft), registry.get(log).head, registry.get(stage)], [null, 5, "record"])
  const { artifact } = await captureArtifact(
    () => {
      registry.set(draft, { parent: null, input: { text: "saved input" }, text: "saved prose", fresh: true })
      registry.set(composition, emptyDraft())
      const pending = node(99, null, "saved prose")
      registry.set(openStreams, 1)
      apply({ kind: "change", revision: "r.1", node: pending, head: NodeId.make(99) })
      while (frames.length) tick()
      assert.equal(registry.get(draft), null)
      assert.equal(registry.get(working), true)
      apply({ kind: "stage", phase: "record" })
      assert.equal(registry.get(stage), "record")
      apply({
        kind: "change",
        revision: "r.1",
        node: { ...pending, stages: { record: { status: "committed" } } },
        head: NodeId.make(99),
      })
      assert.equal(registry.get(working), true)
      assert.equal(registry.get(stage), "record")
      registry.set(openStreams, 0)
      apply({ kind: "streamEnd" })
      assert.equal(registry.get(stage), null)
      assert.equal(registry.get(working), false)
      apply({
        kind: "change",
        revision: "r.1",
        node: { ...pending, stages: { record: { status: "failed" } } },
        head: NodeId.make(99),
      })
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
  apply({ kind: "change", revision: "r.1", node: node(100, 99, "child"), head: NodeId.make(100) })
  apply({ kind: "change", revision: "r.1", node: node(99, null, "parent"), updated: [updated], head: NodeId.make(100) })
  assert.equal(registry.get(log).nodes.get(NodeId.make(100))?.heading, "new heading")
})

test("Record finishes while the prose is still playing out (a backgrounded tab): the commit waits behind the node", () => {
  // Record finishes while the prose is still playing out (a backgrounded tab): the commit waits behind the node, not dropped.
  registry.set(draft, { parent: NodeId.make(100), input: { text: "late" }, text: "", fresh: true })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "a long tail of prose" } })
  const late = node(101, 100, "a long tail of prose")
  apply({ kind: "change", revision: "r.1", node: late, head: NodeId.make(101) })
  apply({ kind: "stage", phase: "record" })
  apply({
    kind: "change",
    revision: "r.1",
    node: { ...late, stages: { record: { status: "committed" } } },
    head: NodeId.make(101),
  })
  n = 0
  while (frames.length && n++ < 400) tick()
  assert.equal(registry.get(log).nodes.get(NodeId.make(101))!.stages?.record?.status, "committed")
  assert.equal(registry.get(working), false)
})

test("a hidden page shows streamed text at once", () => {
  const page = { hidden: false }
  Object.defineProperty(globalThis, "document", { value: page, configurable: true })
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(1), input: { text: "go" }, text: "" },
  })
  apply({ kind: "delta", part: { type: "text-delta", id: "a", text: "甲" } })
  page.hidden = true
  flushHiddenProse()
  assert.equal(registry.get(draft)?.text, "甲")
  apply({ kind: "delta", part: { type: "text-delta", id: "b", text: "丙" } })
  assert.equal(registry.get(draft)?.text, "甲丙")
  const latestContext = { state: {}, derived: {} }
  apply({ kind: "change", revision: "r.1", head: NodeId.make(11), node: { ...node(11, 1, "甲丙"), latestContext } })
  apply({ kind: "change", revision: "r.1", head: NodeId.make(12), node: { ...node(12, 11, "次"), latestContext } })
  apply({ kind: "streamEnd" })
  assert.equal(registry.get(working), false)
  assert.equal(registry.get(log).nodes.get(NodeId.make(11))?.latestContext, undefined)
  assert.deepEqual(registry.get(log).nodes.get(NodeId.make(12))?.latestContext, latestContext)

  page.hidden = false
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(12), input: { text: "go" }, text: "" },
  })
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
  apply({ kind: "attach", runId: null, phase: "narrate", draft: null })
  apply({ kind: "delta", part: { type: "text-delta", id: "p", text: "尚未落地的过场" } })
  apply({
    kind: "change",
    revision: "r.1",
    head: NodeId.make(12),
    node: { ...node(12, 11, "次"), stages: { passage: { status: "skipped" } } },
  })
  apply({ kind: "streamEnd" })
  assert.equal(registry.get(log).nodes.get(NodeId.make(12))?.stages?.passage?.status, "skipped")
  assert.equal(registry.get(working), false)
  assert.equal(frames.length, 0)
})

test("a covered reader suspends 60fps grapheme playout and flushes deltas directly", () => {
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(12), input: { text: "go" }, text: "" },
  })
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

test("playout keeps CJK closing punctuation attached and wakes cleanly after a pause without dumping a burst", () => {
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(12), input: { text: "go" }, text: "" },
  })
  apply({ kind: "delta", part: { type: "text-delta", id: "u1", text: "好。" } })
  tick()
  assert.equal(registry.get(draft)?.text, "好。", "closing CJK punctuation lands with the character before it")
  assert.equal(frames.length, 0, "idle after draining the buffer")

  // Simulate a 300ms Claude-like stall between chunks before a 20-char burst arrives.
  clock += 300
  apply({
    kind: "delta",
    part: { type: "text-delta", id: "u2", text: "风吹过长廊，灯影摇晃不定，远处传来脚步声。" },
  })
  tick()
  const afterWake = registry.get(draft)!.text
  assert.equal(
    afterWake,
    "好。风",
    `waking after a pause reveals a single unit instead of dumping a multi-frame burst: ${afterWake}`,
  )
  // Drain to completion when narrate ends (held change triggers ~0.3s catch-up, then waits out the 340ms reveal settle).
  const fullProse = "好。风吹过长廊，灯影摇晃不定，远处传来脚步声。"
  apply({
    kind: "change",
    revision: "r.1",
    head: NodeId.make(13),
    node: node(13, 12, fullProse),
  })
  let playSteps = 0
  while (registry.get(draft)?.text !== fullProse && playSteps++ < 40) tick()
  assert.equal(registry.get(draft)?.text, fullProse)
  assert.ok(playSteps <= 25, `end-of-stream catch-up finishes within ~0.3s (took ${playSteps} frames)`)
  assert.notEqual(registry.get(draft), null, "held change waits for the reveal settle window before landing")
  let settleSteps = 0
  while (frames.length && settleSteps++ < 40) tick()
  assert.equal(frames.length, 0)
  assert.equal(registry.get(draft), null)
  apply({ kind: "streamEnd" })
})

test("held settling stage and change wait for the reveal settle window, while flushHiddenProse bypasses it", () => {
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(13), input: { text: "go" }, text: "" },
  })
  apply({ kind: "delta", part: { type: "text-delta", id: "s1", text: "终。" } })
  tick()
  assert.equal(registry.get(draft)?.text, "终。")

  // Settling stage and landing change arrive immediately after the last emitted chunk.
  apply({ kind: "stage", phase: "polish" })
  apply({ kind: "change", revision: "r.1", head: NodeId.make(14), node: node(14, 13, "终。") })

  // Still inside the 340ms reveal settle window (~320ms elapsed = 20 frames of 16ms): both remain held.
  for (let i = 0; i < 20; i++) tick()
  assert.equal(registry.get(stage), "narrate", "settling stage waits while trailing blur-in is active")
  assert.notEqual(registry.get(draft), null, "draft stays mounted until reveal settle window elapses")

  // Two more frames push elapsed time past 340ms: held events drain cleanly.
  tick()
  tick()
  assert.equal(registry.get(draft), null)
  assert.equal(registry.get(log).head, 14)
  assert.equal(frames.length, 0)
  apply({ kind: "streamEnd" })

  // Covering/hiding the reader bypasses the reveal settle wait immediately.
  apply({
    kind: "attach",
    runId: null,
    phase: "narrate",
    draft: { parent: NodeId.make(14), input: { text: "go" }, text: "" },
  })
  apply({ kind: "delta", part: { type: "text-delta", id: "s2", text: "即。" } })
  tick()
  apply({ kind: "stage", phase: "record" })
  apply({ kind: "change", revision: "r.1", head: NodeId.make(15), node: node(15, 14, "即。") })
  assert.notEqual(registry.get(draft), null)
  setReaderCovered(true)
  assert.equal(registry.get(draft), null, "flushHiddenProse bypasses reveal settle wait immediately")
  assert.equal(registry.get(log).head, 15)
  assert.equal(frames.length, 0)
  setReaderCovered(false)
  apply({ kind: "streamEnd" })
})
