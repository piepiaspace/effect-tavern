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
  const element: FrontendFrame = {
    contentWindow: {
      postMessage: (data, _origin, ports) => {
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
  return { element, load }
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

test("same-frame snapshot and draft delta never double-append text, and remounting mid-stream keeps receiving deltas", async () => {
  const streamView = Schema.decodeUnknownSync(ViewSpec)({
    id: "reader",
    html: "<div></div>",
    script: `
      tavern.subscribe((s) => {
        if (s.draft) tavern.fill("snap:" + s.draft.text)
      })
      tavern.on("draft:delta", (e) => tavern.fill("delta:" + e.delta + "=" + e.text))
      tavern.fill("init:" + (tavern.current.draft ? tavern.current.draft.text : ""))
    `,
  })
  const makeSnap = (text: string, revision: string): FrontendSnapshot =>
    projectFrontendSnapshot({
      view: streamView,
      latest: true,
      interactive: true,
      status: { phase: "narrate", busy: true, streaming: true, runId: "run-1" },
      revision,
      state: {},
      turn: null,
      draft: {
        runId: "run-1",
        parentId: null,
        targetNumber: 1,
        input: { text: "hi" },
        nodeId: null,
        phase: "narrate",
        text,
        events: [],
        told: [],
      },
    })

  // 1. Remount mid-stream with initial draft "A", then push "AB" without calling pushDraft first
  const remountFills: string[] = []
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
  const remountHost = mountFrontendHost(remountFrame.element, {
    viewId: streamView.id,
    initialSnapshot: initial,
    onFill: ({ text }) => {
      remountFills.push(text ?? "")
      const fn = wake
      wake = undefined
      fn?.()
    },
  })
  remountFrame.load()
  await waitUntil(() => remountFills.length >= 1)
  remountHost.pushDraftText("run-1", "AB")
  await waitUntil(() => remountFills.length >= 3)
  assert.deepEqual(remountFills, ["init:A", "delta:B=AB", "snap:AB"])

  // 2. Same frame: pushDraftText("ABC") AND pushSnapshot already carrying "ABC" -> guest gets "ABC", never "ABCC"
  remountFills.length = 0
  remountHost.pushDraftText("run-1", "ABC")
  remountHost.pushSnapshot("update", makeSnap("ABC", "r.2"))
  await waitUntil(() => remountFills.length >= 1)
  // Flush a second frame via pushComposer/snapshot to confirm no stray delta arrives after "snap:ABC"
  remountHost.pushSnapshot("update", makeSnap("ABCD", "r.3"))
  remountHost.pushDraftText("run-1", "ABCDE")
  await waitUntil(() => remountFills.length >= 4)
  assert.deepEqual(remountFills, ["snap:ABC", "snap:ABCD", "delta:E=ABCDE", "snap:ABCDE"])
  remountHost.close()
})
