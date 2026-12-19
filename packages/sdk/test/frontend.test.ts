// A card's view in a page that is not the client's: the document from `buildFrontendDocument`, its scripts run in a
// window of their own, and `mountFrontendHost` beside it, all from `@effect-tavern/sdk/frontend` alone. The frame
// shakes hands, the view reads its snapshot, its command is answered after the snapshot it caused, and its stop reaches
// the host at once.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { runInNewContext } from "node:vm"
import { Schema } from "effect"
import {
  buildFrontendDocument,
  mountFrontendHost,
  projectFrontendSnapshot,
  type FrontendControlSignal,
  type FrontendFrame,
  type FrontendRpcCall,
  type FrontendSnapshot,
  ViewSpec,
} from "@effect-tavern/sdk/frontend"

const view = Schema.decodeUnknownSync(ViewSpec)({
  id: "shop",
  html: "<div></div>",
  script: `
    tavern.on("state:patch", (e) => tavern.fill("patched:" + e.after.gold))
    tavern.fill("read:" + tavern.current.state.gold)
    void tavern.act("buy").then((s) => {
      tavern.fill("answered:" + s.state.gold)
      tavern.stop()
    })
  `,
})
const snapshotAt = (gold: number, revision: string): FrontendSnapshot =>
  projectFrontendSnapshot({
    view,
    latest: true,
    interactive: true,
    status: { phase: "idle", busy: false, streaming: false, runId: "run-1" },
    revision,
    state: { gold },
    turn: null,
  })

/** A page's frame: the document's scripts run in a window of their own, which hears what the host posts to it. */
const frame = (doc: string) => {
  const listeners: Record<string, ((e: unknown) => void)[]> = {}
  const on = (type: string, fn: (e: unknown) => void) => void (listeners[type] ??= []).push(fn)
  const page: Record<string, unknown> = {
    console,
    setTimeout,
    queueMicrotask,
    addEventListener: on,
    document: { addEventListener: on },
  }
  page.window = page
  let loaded: (() => void) | undefined
  let guestPort: MessagePort | undefined
  const element: FrontendFrame = {
    contentWindow: {
      postMessage: (data, _origin, ports) => {
        if (ports?.[0]) guestPort = ports[0]
        for (const fn of listeners.message ?? []) fn({ data, ports })
      },
    },
    addEventListener: (_type, fn) => void (loaded = fn),
    removeEventListener: () => {},
  }
  const load = () => {
    const scripts = [...doc.matchAll(/<script id="__tavern_(?:prelude|author_js)__">([\s\S]*?)<\/script>/g)]
    for (const [, code] of scripts) runInNewContext(code, page)
    loaded?.()
  }
  return { element, load, port: () => guestPort }
}

test("a view mounted against the SDK's host shakes hands, reads, commands and stops with no client code", async () => {
  const fills: string[] = []
  const controls: FrontendControlSignal[] = []
  const calls: FrontendRpcCall[] = []
  const done = Promise.withResolvers<void>()
  const first = snapshotAt(20, "r.1")
  const doc = buildFrontendDocument({ view, snapshot: first })
  const { element, load } = frame(doc)
  const host = mountFrontendHost(element, {
    viewId: view.id,
    initialSnapshot: first,
    onFill: ({ text }) => void fills.push(text ?? ""),
    onControl: (signal) => {
      controls.push(signal)
      done.resolve()
    },
    onRpc: async (call) => {
      calls.push(call)
      return { snapshot: snapshotAt(15, "r.2") }
    },
  })
  load()
  await done.promise
  host.close()
  // naming the revision it decided on
  assert.deepEqual(calls, [
    { method: "command", command: { kind: "act", action: { type: "buy" }, expectedRevision: "r.1" } },
  ])
  // the view read the snapshot its document was built with, then the patch its command caused, then the answer
  assert.deepEqual(fills, ["read:20", "patched:15", "answered:15"])
  assert.deepEqual(controls, [{ action: "stop", runId: "run-1" }])
})

test("same-frame snapshot, draft delta, status, and history resync stay monotonic and never revert", async () => {
  const streamView = Schema.decodeUnknownSync(ViewSpec)({
    id: "reader",
    history: 5,
    html: "<div></div>",
    script: `
      tavern.subscribe((s) => {
        tavern.fill("snap:" + s.status.phase + ":" + (s.draft ? s.draft.text : ""))
      })
      tavern.on("draft:delta", (e) => tavern.fill("delta:" + e.delta + "=" + e.text))
      tavern.on("status:change", (e) => tavern.fill("status:" + e.phase))
      tavern.fill("init:" + (tavern.current.draft ? tavern.current.draft.text : ""))
    `,
  })
  const makeSnap = (text: string, revision: string, phase: "narrate" | "polish" = "narrate"): FrontendSnapshot =>
    projectFrontendSnapshot({
      view: streamView,
      latest: true,
      interactive: true,
      status: { phase, busy: true, streaming: phase === "narrate", runId: "run-1" },
      revision,
      state: {},
      turn: null,
      history: [],
      draft: {
        runId: "run-1",
        parentId: null,
        targetNumber: 1,
        input: { text: "hi" },
        nodeId: null,
        phase,
        text,
        events: [],
        told: [],
      },
    })

  // 1. Remount mid-stream with initial draft "A", then push "AB" without calling pushDraft first
  const fills: string[] = []
  let wake: (() => void) | undefined
  const waitUntil = (pred: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (pred()) resolve()
        else wake = check
      }
      check()
    })
  const initial = makeSnap("A", "r.1")
  const remountFrame = frame(buildFrontendDocument({ view: streamView, snapshot: initial }))
  const host = mountFrontendHost(remountFrame.element, {
    viewId: streamView.id,
    history: 5,
    initialSnapshot: initial,
    onFill: ({ text }) => {
      fills.push(text ?? "")
      const fn = wake
      wake = undefined
      fn?.()
    },
  })
  remountFrame.load()
  await waitUntil(() => fills.length >= 1)
  host.pushDraftText("run-1", "AB")
  await waitUntil(() => fills.length >= 3)
  assert.deepEqual(fills, ["init:A", "delta:B=AB", "snap:narrate:AB"])

  // 2. Same frame: pushDraftText("XYZ") THEN pushSnapshot("XYZW") -> guest gets "XYZW", never reverts to "XYZ"
  fills.length = 0
  host.pushDraftText("run-1", "XYZ")
  host.pushSnapshot("update", makeSnap("XYZW", "r.2"))
  await waitUntil(() => fills.length >= 1)
  assert.deepEqual(fills, ["snap:narrate:XYZW"])

  // 3. Same frame: pushSnapshot(status="narrate") THEN pushStatus("polish") -> guest ends in "polish", never reverts
  fills.length = 0
  host.pushSnapshot("update", makeSnap("XYZW", "r.3", "narrate"))
  host.pushStatus({ phase: "polish", busy: true, streaming: false, runId: "run-1" })
  await waitUntil(() => fills.length >= 3)
  assert.deepEqual(fills, ["snap:polish:XYZW", "status:polish", "snap:polish:XYZW"])

  // 4. Snapshot draft "AB", then delta to "XY", then guest history resync -> resync preserves "XY" (never reverts to "AB")
  fills.length = 0
  host.pushSnapshot("update", makeSnap("AB", "r.4", "narrate"))
  await waitUntil(() => fills.length >= 1)
  assert.deepEqual(fills, ["snap:narrate:AB"])
  fills.length = 0
  host.pushDraftText("run-1", "XY")
  await waitUntil(() => fills.length >= 2)
  assert.deepEqual(fills, ["delta:XY=XY", "snap:narrate:XY"])
  fills.length = 0
  remountFrame.port()!.postMessage({ kind: "resync" })
  await waitUntil(() => fills.length >= 1)
  assert.deepEqual(fills, ["snap:narrate:XY"])
  host.close()
})
