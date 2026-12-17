// A card view's stop and skip (frontend snapshot.ts `runReaderControl`): the player's Stop or skip for the run the view
// named, sent naming that run to its server, and nothing for any other or when idle. And the historical view's height cache (frontend host.ts): its story's key,
// its own height for each width it was measured at, the latest for a width not measured yet.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { NodeId, RunId } from "@effect-tavern/runtime/src/ids.ts"

const asked: string[] = []
;(globalThis as any).fetch = async (url: string, init?: RequestInit) => {
  asked.push(`${init?.method ?? "GET"} ${String(url)}${typeof init?.body === "string" ? ` ${init.body}` : ""}`)
  return Response.json({ stopped: "halted" })
}
// `decode-named-character-reference`'s browser condition creates a detached `<i>` at module init.
;(globalThis as { document?: unknown }).document ??= {
  documentElement: { lang: "", dataset: { theme: "light" } },
  activeElement: null,
  querySelectorAll: () => [],
  createElement: () => ({ innerHTML: "", textContent: "" }),
}
const { runReaderControl } = await import("../src/frontend/snapshot.ts")
const { getCachedViewHeight, setCachedViewHeight } = await import("../src/frontend/host.ts")
const { run } = await import("../src/run-id.ts")
const { registry, runNode, stage, working } = await import("../src/store.ts")

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const stops = () => asked.filter((a) => a.startsWith("POST ") && a.includes("/stop")).length
const skips = () => asked.filter((a) => a.includes('"skipStage"'))

test("a view's stop and skip reach the run they named and no other", async () => {
  const current = RunId.make("run-a")
  registry.set(stage, "record")
  registry.set(runNode, NodeId.make(7))
  registry.set(run, current) // as its server named it
  assert.equal(registry.get(working), true)

  runReaderControl({ action: "skipStage", runId: "a run that ended", stage: "record" })
  await settle()
  assert.deepEqual(skips(), [], "a skip for another run does nothing")
  runReaderControl({ action: "skipStage", runId: current, stage: "record" })
  await settle()
  assert.equal(skips().length, 1, "a skip for the run is sent to it")
  assert.match(skips()[0], /"runId":"run-a"/, "naming it")
  assert.match(skips()[0], /"node":7/, "on the node the run is on, unsaid")
  assert.match(skips()[0], /"stage":"record"/)
  registry.set(stage, "record") // this stub's answer to the skip ended the stream, and with it the stage
  runReaderControl({ action: "skipStage", runId: current, stage: "theater", nodeId: NodeId.make(5) })
  await settle()
  assert.match(skips()[1] ?? "", /"node":5.*"stage":"theater"|"stage":"theater".*"node":5/, "or on the node it names")

  registry.set(stage, "record")
  runReaderControl({ action: "stop", runId: "a run that ended" })
  await settle()
  assert.equal(stops(), 0, "a stop for another run does nothing")

  runReaderControl({ action: "stop", runId: current })
  await settle()
  assert.equal(stops(), 1, "the run the view named is stopped")
  assert.ok(
    asked.some((a) => a.includes("/stop?runId=run-a")),
    "naming it",
  )

  registry.set(run, RunId.make("run-b")) // the next run, while a late stop for the one before arrives
  runReaderControl({ action: "stop", runId: current })
  await settle()
  assert.equal(stops(), 1, "a late stop leaves the next run running")

  registry.set(stage, null)
  assert.equal(registry.get(working), false)
  runReaderControl({ action: "stop", runId: current })
  await settle()
  assert.equal(stops(), 1, "idle: nothing to stop")
})

test("a view's height is cached by its story's key and by width", () => {
  setCachedViewHeight("story-1:4:hud", 360, 200)
  setCachedViewHeight("story-1:4:hud", 180, 420)
  assert.equal(getCachedViewHeight("story-1:4:hud", 360), 200)
  assert.equal(getCachedViewHeight("story-1:4:hud", 365), 200, "a few pixels off is the same 16px bucket")
  assert.equal(getCachedViewHeight("story-1:4:hud", 181), 420)
  assert.equal(getCachedViewHeight("story-1:4:hud", 720), 420, "a width not measured yet reads the latest height")
  setCachedViewHeight("story-1:4:hud", 360, 210)
  assert.equal(getCachedViewHeight("story-1:4:hud", 720), 210)
  assert.equal(getCachedViewHeight("story-2:4:hud", 360), undefined, "another story's node of the same id")
  setCachedViewHeight("story-1:5:hud", 360, 0)
  assert.equal(getCachedViewHeight("story-1:5:hud", 360), undefined, "nothing measured is nothing cached")
})
