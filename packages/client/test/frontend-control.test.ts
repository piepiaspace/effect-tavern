// A card view's stop and skip (frontend snapshot.ts `runReaderControl`): the player's Stop or skip for the run the view
// named, sent naming that run to its server, and nothing for any other or when idle. And the frame's host (frontend
// host.ts): a control reaches the reader at once, beside an rpc still in flight; the host's light or dark reaches the
// view as data alone.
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
const { mountFrontendHost } = await import("@effect-tavern/runtime/src/frontend/host.ts")
const { projectFrontendSnapshot } = await import("@effect-tavern/runtime/src/frontend/project.ts")
const { run } = await import("../src/run-id.ts")
const { registry } = await import("../src/atom.ts")
const { draft, log, openStreams, runNode, stage, working } = await import("../src/turn-state.ts")
const { apply } = await import("../src/story-events.ts")
const L = await import("@effect-tavern/runtime/src/log.ts")
const { timelineNode } = await import("./fixtures.ts")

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

test("a run's events reach the store as they come: a view's skip of the stage the run just entered reaches it", async () => {
  const node = NodeId.make(3)
  registry.set(log, L.of({ nodes: [timelineNode(3, null, "旧的一段。")], head: node }))
  registry.set(openStreams, 1)
  registry.set(run, RunId.make("run-r"))
  registry.set(runNode, null) // a reword: the run is on no node until its node lands
  registry.set(draft, { parent: null, input: { text: "" } })
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "风从北边来，一句接一句地写下去。".repeat(8) } })
  apply({ kind: "change", revision: "r.2", head: node, node: timelineNode(3, null, "风从北边来。") })
  apply({ kind: "stage", phase: "record" })
  assert.equal(registry.get(stage), "record", "the story is where its server says")
  assert.equal(registry.get(draft), null, "the draft landed with its node")
  const before = skips().length
  runReaderControl({ action: "skipStage", runId: "run-r", stage: "record" })
  await settle()
  assert.equal(skips().length, before + 1, "the skip is sent")
  assert.match(skips().at(-1)!, /"node":3/, "on the node that landed")
  registry.set(openStreams, 0)
  apply({ kind: "streamEnd" })
})

/** A frame's host on a stand-in iframe: the guest's end of the channel, and what the host posts down it. */
const hosted = (handlers: Omit<Parameters<typeof mountFrontendHost>[1], "viewId">) => {
  let load: (() => void) | undefined
  let guest: MessagePort | undefined
  const iframe = {
    addEventListener: (type: string, fn: () => void) => {
      if (type === "load") load = fn
    },
    removeEventListener: () => {},
    contentWindow: {
      postMessage: (_msg: unknown, _origin: string, ports: MessagePort[]) => {
        guest = ports[0]
      },
    },
  } as unknown as HTMLIFrameElement
  const session = mountFrontendHost(iframe, { viewId: "hud", ...handlers })
  load?.()
  const received: { kind: string; [k: string]: unknown }[] = []
  guest!.onmessage = (e) => {
    received.push(e.data)
    changed()
  }
  guest!.start()
  return { session, guest: guest!, received }
}
/** Waits for `ok`, woken by each message, control and rpc the host's stand-in sees (the test's timeout, if never). */
const waits: (() => void)[] = []
const changed = () => {
  for (const wake of waits.splice(0)) wake()
}
const until = async (ok: () => boolean) => {
  while (!ok()) await new Promise<void>((wake) => waits.push(wake))
  return true
}

test("a view's stop and its reads reach the reader at once, beside the command they would wait behind", async () => {
  const controls: unknown[] = []
  let release!: () => void
  let rpcs = 0
  let previews = 0
  const { session, guest, received } = hosted({
    onControl: (signal) => {
      controls.push(signal)
      changed()
    },
    onRpc: (call) => {
      if (call.method === "previewAct") {
        previews++
        return Promise.resolve({ value: "tried" })
      }
      rpcs++
      changed()
      return new Promise((resolve) => (release = () => resolve({})))
    },
  })
  guest.postMessage({
    kind: "rpc",
    reqId: 1,
    call: { method: "command", command: { kind: "advance", input: { text: "走吧。" } } },
  })
  guest.postMessage({
    kind: "rpc",
    reqId: 2,
    call: { method: "command", command: { kind: "act", action: { type: "wait" } } },
  })
  assert.ok(await until(() => rpcs === 1), "the send is in flight, the act waits behind it")
  guest.postMessage({ kind: "control", signal: { action: "stop", runId: "run-a" } })
  assert.ok(await until(() => controls.length === 1), "the stop is not queued behind the send")
  assert.deepEqual(controls, [{ action: "stop", runId: "run-a" }])
  guest.postMessage({ kind: "rpc", reqId: 3, call: { method: "previewAct", action: { type: "wait" } } })
  guest.postMessage({ kind: "rpc", reqId: 4, call: { method: "earlier", before: 1, count: 5 } })
  const answered = (id: number) => received.some((m) => m.kind === "ack" && m.reqId === id)
  assert.ok(await until(() => answered(3) && answered(4)), "a move tried and older turns asked for are answered")
  assert.equal(previews, 1)
  assert.equal(rpcs, 1, "the act still waits")
  release()
  assert.ok(await until(() => received.some((m) => m.kind === "ack" && m.reqId === 1)), "the send answers")
  assert.ok(await until(() => rpcs === 2), "then the act runs")
  release()
  session.close()
})

test("the host's light or dark reaches a view as data: theme:change and the snapshot, nothing else", async () => {
  const snap = (scheme: "light" | "dark") =>
    projectFrontendSnapshot({
      view: { id: "hud" as never },
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      revision: "r.0",
      state: {},
      turn: null,
      scheme,
    })
  const { session, received } = hosted({ initialSnapshot: snap("light") })
  session.pushSnapshot("update", snap("dark"))
  assert.ok(await until(() => received.length === 1), "the update is posted, one frame one message")
  const { kind, messages } = received[0] as { kind: string; messages: { kind: string }[] }
  assert.equal(kind, "batch")
  assert.deepEqual(
    messages.map((m) => m.kind),
    ["theme:change", "snapshot"],
  )
  assert.deepEqual(messages[0], { kind: "theme:change", scheme: "dark" })
  assert.deepEqual(Object.keys(messages[1]).sort(), ["kind", "reason", "snapshot"])
  session.pushSnapshot("update", snap("dark"))
  assert.ok(await until(() => received.length === 2))
  assert.equal(received[1].kind, "snapshot", "the same side says nothing of a theme")
  session.close()
})
