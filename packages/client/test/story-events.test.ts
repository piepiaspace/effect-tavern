// The open story's stream applied the moment it arrives (story-events.ts): the line follows a checkout, a draft's prose
// is in the store as it comes, a stage, a node and a failure land at once, and a passage opens beneath its parent.
import { test } from "vite-plus/test"
import { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { captureArtifact, expectNoDiagnostics } from "@solidjs/diagnostics"
import assert from "node:assert/strict"
import { CLOCKED } from "./clocked.ts"
import { emptyDraft, composition } from "../src/composition.ts"
import { timelineNode as node } from "./fixtures.ts"
import { apply } from "../src/story-events.ts"
import { draft, draftText, log, stage, working, openStreams, error, runNode } from "../src/turn-state.ts"
import { path } from "../src/reading-line.ts"
import { registry } from "../src/atom.ts"

registry.set(log, L.of({ nodes: [node(0, null, "root"), node(1, 0, "a"), node(2, 0, "b")], head: NodeId.make(2) }))
const line = () => registry.get(path).map((n) => n.id)

test("the line follows a checkout, and a draft's prose is in the store as it comes", () => {
  assert.deepEqual(line(), [0, 2])
  apply({ kind: "change", revision: "r.1", head: NodeId.make(1) }) // a checkout's reply
  assert.deepEqual(line(), [0, 1])
  registry.set(draft, { parent: NodeId.make(1), input: { text: "x" } })
  registry.set(draftText, "")
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "reasoning-delta", id: "r0", text: "hmm" } })
  assert.equal(registry.get(draft)!.thinking, true) // reasoning distinguishes thinking from waiting before prose arrives
  apply({ kind: "change", revision: "r.1", head: NodeId.make(2) }) // a checkout while the turn streams: the draft stays
  assert.deepEqual([registry.get(log).head, registry.get(draft)?.parent], [2, 1])
  apply({ kind: "change", revision: "r.1", head: NodeId.make(1) })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "he" } })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "llo" } })
  assert.equal(registry.get(draftText), "hello")
  assert.equal(registry.get(draft)!.thinking, undefined) // prose started: thinking clears
})

test("a narrate without a target resumes the same prose, a node lands at once, and a passage starts beneath it", () => {
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "!" } })
  assert.equal(registry.get(draftText), "hello!")
  apply({ kind: "change", revision: "r.1", node: node(3, 1, "hello!"), head: NodeId.make(3) })
  assert.equal(registry.get(draft), null)
  apply({ kind: "stage", phase: "narrate", draft: { parent: NodeId.make(3), input: { text: "" } } })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "again" } })
  assert.equal(registry.get(draftText), "again")
  apply({ kind: "change", revision: "r.1", node: node(4, 3, "again"), head: NodeId.make(4) })
  assert.equal(registry.get(draft), null)
  assert.deepEqual(line(), [0, 1, 3, 4])
})

test("a stage, the node and its record land as they arrive, however much prose came before them", async () => {
  registry.set(openStreams, 1)
  registry.set(draft, { parent: NodeId.make(4), input: { text: "y" } })
  registry.set(draftText, "")
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "slow words ".repeat(40) } })
  apply({ kind: "change", revision: "r.1", node: node(5, 4, "slow words"), head: NodeId.make(5) })
  apply({ kind: "stage", phase: "record" })
  assert.deepEqual(
    [registry.get(draft), registry.get(log).head, registry.get(stage), registry.get(runNode)],
    [null, 5, "record", 5],
  )
  registry.set(openStreams, 0)
  apply({ kind: "streamEnd" })
  const { artifact } = await captureArtifact(
    () => {
      registry.set(draft, { parent: null, input: { text: "saved input" }, fresh: true })
      registry.set(draftText, "saved prose")
      registry.set(composition, emptyDraft())
      const pending = node(99, null, "saved prose")
      registry.set(openStreams, 1)
      apply({ kind: "change", revision: "r.1", node: pending, head: NodeId.make(99) })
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

test("an ancestor correction replaces descendant presentation projections for every attached client", () => {
  const updated = { ...node(100, 99, "child"), heading: "new heading" }
  apply({ kind: "change", revision: "r.1", node: node(100, 99, "child"), head: NodeId.make(100) })
  apply({ kind: "change", revision: "r.1", node: node(99, null, "parent"), updated: [updated], head: NodeId.make(100) })
  assert.equal(registry.get(log).nodes.get(NodeId.make(100))?.heading, "new heading")
})

test("a passage skipped and its stream's end take effect at once", () => {
  apply({ kind: "change", revision: "r.1", head: NodeId.make(11), node: node(11, 1, "甲") })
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
})
