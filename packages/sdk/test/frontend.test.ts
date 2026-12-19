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
