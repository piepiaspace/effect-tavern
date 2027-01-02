// Structural regression tests for Round 2 streaming isolation:
// 1. `chatIndex` runs 0 times across pure text/reasoning streaming bursts and rebuilds when `tool-end` completes.
// 2. rAF coalescing batches consecutive text/reasoning deltas into 1 update per frame and flushes ahead of structural frames.
// 3. Per-parent `siblingsOf` projections isolate historical turns when new turns land under another parent.
// 4. `segmentTurnPartsIncremental` preserves exact object identity for completed segments while only the tail streams.
import assert from "node:assert/strict"
import { createEffect, createMemo, createRoot, createSignal, flush } from "solid-js"
import { test } from "vite-plus/test"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLiveStep, ChatLiveToolCall, ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { Revision } from "@effect-tavern/runtime/src/revision.ts"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { chatIndex, EMPTY_INDEX, extendChatIndex, sameCompletedTools } from "../src/chat-index.ts"
import { segmentTurnPartsIncremental, type SegmentMemo } from "../src/chat-segments.ts"
import { activate, held, line, live, liveIndexTurn, run, siblingsOf as chatSiblingsOf } from "../src/chat-state.ts"
import { siblingsOf as storySiblingsOf } from "../src/reading-line.ts"
import { log as storyLog } from "../src/turn-state.ts"
import { timelineNode } from "./fixtures.ts"

const encoder = new TextEncoder()
const sseFrames = (frames: readonly [string, unknown][]) =>
  encoder.encode(frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""))
const waitUntil = async (cond: () => boolean, limit = 100): Promise<void> => {
  for (let i = 0; i < limit; i++) {
    if (cond()) return
    await Promise.resolve()
  }
  assert.ok(cond(), "condition did not become true within microtask budget")
}

const makeTurn = (id: number, parent: number | null, status: ChatTurn["status"] = "generated"): ChatTurn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text: `turn ${id}` },
  status,
  steps: [],
})

const resetChat = () => {
  registry.set(live, null)
  registry.set(held, null)
  flush()
}

test("chatIndex rebuilds 0 times during pure text/reasoning streaming and rebuilds when tool-end completes", async () => {
  resetChat()
  const convId = StoryId.make(42)
  const n0 = makeTurn(1, null)
  const pending = makeTurn(2, 1, "pending")
  registry.set(held, {
    id: convId,
    log: L.of({ nodes: [n0], head: n0.id }),
    revision: Revision.make("1"),
    settings: {},
    inherited: null,
  })
  flush()

  let indexRuns = 0
  let lastIndex = chatIndex([])
  const stop = createRoot((dispose) => {
    const idx = createMemo(() => {
      indexRuns++
      const snap = liveIndexTurn()
      const turns = line()
      return chatIndex(turns.map((n) => (snap && snap.id === n.id ? snap : n)))
    })
    createEffect(idx, (v) => {
      lastIndex = v
    })
    return dispose
  })
  flush()

  const origFetch = globalThis.fetch
  let controller!: ReadableStreamDefaultController<Uint8Array>
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes("/commands")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
          },
        }),
      )
    }
    if (url.endsWith(`/chats/${convId}`)) {
      return Response.json({
        chat: { id: convId, busy: false, settings: {} },
        nodes: [n0, { ...pending, status: "generated" }],
        head: pending.id,
        next: NodeId.make(3),
        revision: Revision.make("3"),
        settings: {},
        inherited: { model: null },
      })
    }
    return Response.json([])
  }) as typeof fetch

  try {
    const runningRun = run({ kind: "send", input: { text: "go" } })
    while (!controller) await Promise.resolve()

    controller.enqueue(
      sseFrames([
        ["run", { kind: "run", runId: "r1" }],
        ["change", { kind: "change", node: pending, head: pending.id, revision: Revision.make("2") }],
      ]),
    )
    await waitUntil(() => registry.get(live)?.view.turn?.id === pending.id)
    flush()
    const runsAfterStart = indexRuns

    // Burst of 30 reasoning + text delta frames (no completed tool calls).
    controller.enqueue(
      sseFrames([
        ...Array.from({ length: 15 }, (): [string, unknown] => [
          "reasoning",
          { kind: "reasoning", node: pending.id, step: 0, part: 0, text: "hmm " },
        ]),
        ...Array.from({ length: 15 }, (): [string, unknown] => [
          "text",
          { kind: "text", node: pending.id, step: 0, part: 1, text: "word " },
        ]),
      ]),
    )
    await waitUntil(
      () =>
        (registry.get(live)?.view.turn?.steps[0]?.parts[1] as { text?: string } | undefined)?.text ===
        "word ".repeat(15),
    )
    flush()
    assert.equal(indexRuns, runsAfterStart, "pure text/reasoning streaming must trigger 0 chatIndex rebuilds")

    // Emit a completed tool-end with a draft -> chatIndex MUST rebuild and pick up the draft!
    controller.enqueue(
      sseFrames([
        [
          "tool-call",
          {
            kind: "tool-call",
            node: pending.id,
            step: 1,
            part: 0,
            toolCallId: "tc1",
            name: "cards_draft",
            input: { card: { id: "lantern", title: "Lantern" } },
          },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 1,
            call: {
              toolCallId: "tc1",
              name: "cards_draft",
              input: { card: { id: "lantern", title: "Lantern" } },
              status: "completed",
              draftId: "draft-1",
              output: { storage: "inline", value: { draft: { id: "draft-1", title: "Lantern", card: "lantern" } } },
            },
          },
        ],
      ]),
    )
    await waitUntil(() => registry.get(liveIndexTurn)?.id === pending.id)
    flush()
    assert.equal(indexRuns, runsAfterStart + 1, "completed tool-end must rebuild chatIndex once")
    assert.deepEqual(lastIndex.drafts.get("draft-1"), { title: "Lantern", card: "lantern" })

    controller.enqueue(sseFrames([["done", { kind: "done" }]]))
    controller.close()
    await runningRun
  } finally {
    globalThis.fetch = origFetch
    stop()
    resetChat()
  }
})

test("rAF coalesces text/reasoning deltas and flushes them before structural frames or cleans up on cancel", async () => {
  resetChat()
  const convId = StoryId.make(43)
  const pending = makeTurn(1, null, "pending")
  registry.set(held, {
    id: convId,
    log: L.of<ChatTurn>(),
    revision: Revision.make("1"),
    settings: {},
    inherited: null,
  })
  flush()

  const rafQueue = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  const origFetch = globalThis.fetch

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id)
  }

  const flushRaf = () => {
    const batch = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of batch) cb(performance.now())
  }

  let controller!: ReadableStreamDefaultController<Uint8Array>
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes("/commands")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
          },
        }),
      )
    }
    return Response.json([])
  }) as typeof fetch

  let liveWrites = 0
  const unsub = registry.subscribe(live, () => {
    liveWrites++
  })

  try {
    const runningRun = run({ kind: "send", input: { text: "hi" } })
    while (!controller) await Promise.resolve()
    controller.enqueue(
      sseFrames([
        ["run", { kind: "run", runId: "r2" }],
        ["change", { kind: "change", node: pending, head: pending.id, revision: Revision.make("2") }],
      ]),
    )
    await waitUntil(() => registry.get(live)?.view.turn?.id === pending.id)
    flush()
    const baselineWrites = liveWrites

    // 10 text deltas arrive in one frame -> buffered into a single rAF callback.
    controller.enqueue(
      sseFrames(
        Array.from({ length: 10 }, (_, i): [string, unknown] => [
          "text",
          { kind: "text", node: pending.id, step: 0, part: 0, text: `${i}` },
        ]),
      ),
    )
    await waitUntil(() => rafQueue.size === 1)
    flush()
    assert.equal(liveWrites, baselineWrites, "buffered deltas must not write live before rAF")
    assert.equal(rafQueue.size, 1, "at most one rAF callback should be scheduled")

    flushRaf()
    flush()
    assert.equal(liveWrites, baselineWrites + 1, "one rAF flush produces a single live update")
    assert.equal(
      (registry.get(live)?.view.turn?.steps[0]?.parts[0] as { text?: string } | undefined)?.text,
      "0123456789",
    )

    // Deltas followed immediately by a structural frame (`tool-input`) flush before the tool frame.
    controller.enqueue(
      sseFrames([
        ["text", { kind: "text", node: pending.id, step: 0, part: 0, text: "!" }],
        [
          "tool-input",
          {
            kind: "tool-input",
            node: pending.id,
            step: 0,
            part: 1,
            toolCallId: "t1",
            name: "docs_read",
          },
        ],
      ]),
    )
    await waitUntil(() => (registry.get(live)?.view.turn?.steps[0]?.parts.length ?? 0) === 2)
    flush()
    assert.equal(rafQueue.size, 0, "structural frame must flush and clear pending rAF")
    const parts = registry.get(live)?.view.turn?.steps[0]?.parts ?? []
    assert.equal(parts.length, 2)
    assert.equal((parts[0] as { text?: string }).text, "0123456789!")
    assert.equal(parts[1]?.type, "tool-call")

    // Buffer more deltas and switch away via `activate(null)` -> pending rAF must be cancelled cleanly.
    controller.enqueue(sseFrames([["text", { kind: "text", node: pending.id, step: 1, part: 0, text: "dropped" }]]))
    await waitUntil(() => rafQueue.size === 1)
    assert.equal(rafQueue.size, 1)
    await activate(null)
    assert.equal(rafQueue.size, 0, "activate(null) must cancel pending rAF")
    assert.equal(registry.get(live), null)

    try {
      controller.close()
    } catch {
      // stream already aborted by activate(null)
    }
    await runningRun
  } finally {
    unsub()
    globalThis.fetch = origFetch
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancel
    resetChat()
  }
})

test("per-parent siblingsOf projections wake only turns under the mutated parent", () => {
  // Story reader log (`reading-line.ts` `siblingsOf`)
  const s0 = timelineNode(0, null, "a", "p0")
  const s1 = timelineNode(1, 0, "b", "p1")
  const s2 = timelineNode(2, 1, "c", "p2")
  registry.set(storyLog, L.of({ nodes: [s0, s1], head: s1.id }))
  flush()

  let rootRuns = 0
  let p0Runs = 0
  let p1Runs = 0
  const stopStory = createRoot((stop) => {
    const r = createMemo(() => {
      rootRuns++
      return storySiblingsOf(null)
    })
    const c0 = createMemo(() => {
      p0Runs++
      return storySiblingsOf(s0.id)
    })
    const c1 = createMemo(() => {
      p1Runs++
      return storySiblingsOf(s1.id)
    })
    createEffect(r, () => {})
    createEffect(c0, () => {})
    createEffect(c1, () => {})
    return stop
  })
  flush()

  assert.deepEqual([rootRuns, p0Runs, p1Runs], [1, 1, 1])
  registry.set(storyLog, L.of({ nodes: [s0, s1, s2], head: s2.id }))
  flush()
  assert.deepEqual(
    [rootRuns, p0Runs, p1Runs],
    [1, 1, 2],
    "adding a turn under parent 1 must wake only parent 1's sibling readers",
  )
  stopStory()

  // Free chat log (`chat-state.ts` `siblingsOf`)
  resetChat()
  const c0 = makeTurn(10, null)
  const c1 = makeTurn(11, 10)
  const c2 = makeTurn(12, 11)
  registry.set(held, {
    id: StoryId.make(99),
    log: L.of({ nodes: [c0, c1], head: c1.id }),
    revision: Revision.make("1"),
    settings: {},
    inherited: null,
  })
  flush()

  let chatRootRuns = 0
  let chatP10Runs = 0
  let chatP11Runs = 0
  const stopChat = createRoot((stop) => {
    const r = createMemo(() => {
      chatRootRuns++
      return chatSiblingsOf(null)
    })
    const m10 = createMemo(() => {
      chatP10Runs++
      return chatSiblingsOf(c0.id)
    })
    const m11 = createMemo(() => {
      chatP11Runs++
      return chatSiblingsOf(c1.id)
    })
    createEffect(r, () => {})
    createEffect(m10, () => {})
    createEffect(m11, () => {})
    return stop
  })
  flush()

  assert.deepEqual([chatRootRuns, chatP10Runs, chatP11Runs], [1, 1, 1])
  registry.update(held, (h) => h && { ...h, log: L.of({ nodes: [c0, c1, c2], head: c2.id }) })
  flush()
  assert.deepEqual(
    [chatRootRuns, chatP10Runs, chatP11Runs],
    [1, 1, 2],
    "adding a chat turn under parent 11 must wake only parent 11's sibling readers",
  )
  stopChat()
  resetChat()
})

test("segmentTurnPartsIncremental preserves exact object identity for completed segments while tail streams", () => {
  const reason = { type: "reasoning", text: "Think first." } as const
  const tool = {
    type: "tool-call",
    call: { name: "docs_read", input: {}, toolCallId: "t1", status: "completed" },
  } as const
  const step0: ChatLiveStep = { parts: [reason, tool, { type: "text", text: "First reply." }] }

  const m1: SegmentMemo = segmentTurnPartsIncremental([step0, { parts: [{ type: "text", text: "Second" }] }])
  const m2: SegmentMemo = segmentTurnPartsIncremental([step0, { parts: [{ type: "text", text: "Second half" }] }], m1)
  assert.equal(m2.segments.length, 3)
  assert.equal(m2.segments[0], m1.segments[0], "completed chain keeps exact reference across tail text deltas")
  assert.equal(m2.segments[1], m1.segments[1], "completed text keeps exact reference across tail text deltas")
  assert.notEqual(m2.segments[2], m1.segments[2])

  // Also within a single active step: completed chain before streaming text keeps its exact reference.
  const single1 = segmentTurnPartsIncremental([{ parts: [reason, tool, { type: "text", text: "A" }] }])
  const single2 = segmentTurnPartsIncremental([{ parts: [reason, tool, { type: "text", text: "AB" }] }], single1)
  assert.equal(single2.segments[0], single1.segments[0], "chain inside active step keeps reference while text streams")
})

test("stale aborted chat follow settling late does not cancel the new conversation's buffered rAF deltas", async () => {
  resetChat()
  const convA = StoryId.make(501)
  const convB = StoryId.make(502)
  const turnB = makeTurn(1, null, "pending")
  registry.set(held, {
    id: convA,
    log: L.of<ChatTurn>(),
    revision: Revision.make("1"),
    settings: {},
    inherited: null,
  })
  flush()

  const rafQueue = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  const origFetch = globalThis.fetch

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id)
  }
  const flushRaf = () => {
    const batch = [...rafQueue.entries()]
    rafQueue.clear()
    for (const [, cb] of batch) cb(performance.now())
  }

  let releaseA!: () => void
  let controllerB!: ReadableStreamDefaultController<Uint8Array>
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes(`/chats/${convA}/commands`)) {
      // Resolves only when explicitly released AFTER convB starts buffering deltas.
      await new Promise<void>((r) => {
        releaseA = r
      })
      return new Response(null, { status: 204 })
    }
    if (url.includes(`/chats/${convB}/commands`)) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controllerB = c
          },
        }),
      )
    }
    if (url.endsWith(`/chats/${convB}`)) {
      return Response.json({
        chat: { id: convB, title: null, starred: false, settings: {}, updated: 1, turns: 0, busy: false },
        nodes: [],
        head: null,
        revision: Revision.make("1"),
        inherited: null,
      })
    }
    return Response.json([])
  }) as typeof fetch

  try {
    // 1. Start stream on convA (in-flight fetch not yet resolved).
    const runA = run({ kind: "send", input: { text: "from A" } })
    await waitUntil(() => typeof releaseA === "function")

    // 2. Switch to convB (aborts convA) and start streaming on convB.
    await activate(convB)
    const runB = run({ kind: "send", input: { text: "from B" } })
    await waitUntil(() => Boolean(controllerB))
    controllerB.enqueue(
      sseFrames([
        ["run", { kind: "run", runId: "rb" }],
        ["change", { kind: "change", node: turnB, head: turnB.id, revision: Revision.make("2") }],
      ]),
    )
    await waitUntil(() => registry.get(live)?.view.turn?.id === turnB.id)

    // 3. ConvB buffers streaming text deltas in its rAF queue (not yet flushed).
    controllerB.enqueue(sseFrames([["text", { kind: "text", node: turnB.id, step: 0, part: 0, text: "Hello B!" }]]))
    await waitUntil(() => rafQueue.size > 0)

    // 4. Now convA's stale aborted request finally settles and runs its cleanup path.
    releaseA()
    await runA

    // 5. ConvB's pending rAF delta MUST still be intact and flush cleanly.
    assert.ok(rafQueue.size > 0, "convA cleanup must not cancel convB's pending rAF frame")
    flushRaf()
    flush()
    const bPart = registry.get(live)?.view.turn?.steps[0]?.parts[0]
    assert.deepEqual(bPart, { type: "text", text: "Hello B!" })

    controllerB.enqueue(sseFrames([["done", { kind: "done" }]]))
    controllerB.close()
    await runB
  } finally {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancel
    globalThis.fetch = origFetch
    resetChat()
  }
})

test("non-indexed tool-end triggers 0 liveIndexTurn updates while indexed tool-end overlays onto baseIndex without rescanning history", async () => {
  resetChat()
  const convId = StoryId.make(44)
  const n0: ChatTurn = {
    ...makeTurn(1, null),
    steps: [
      {
        parts: [
          {
            type: "tool-call",
            call: {
              toolCallId: "base-draft",
              name: "cards_draft",
              input: { edit: { card: "card-1" } },
              status: "completed",
              draftId: "d-1",
              output: { storage: "inline", value: { draft: { id: "d-1", title: "Shuen", card: "card-1" } } },
            },
          },
        ],
      },
    ],
  }
  const pending = makeTurn(2, 1, "pending")
  registry.set(held, {
    id: convId,
    log: L.of({ nodes: [n0], head: n0.id }),
    revision: Revision.make("1"),
    settings: {},
    inherited: null,
  })
  flush()

  let baseRuns = 0
  let indexEffects = 0
  let lastIndex = EMPTY_INDEX
  const stop = createRoot((dispose) => {
    const lv = read(live)
    const liveId = createMemo(() => lv()?.view.turn?.id)
    const turns = read(line)
    const committedTurns = createMemo(
      () => {
        const activeId = liveId()
        return turns().filter((n) => n.id !== activeId && n.status !== "pending")
      },
      { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
    )
    const baseIndex = createMemo(() => {
      baseRuns++
      return chatIndex(committedTurns())
    })
    const indexedLive = read(liveIndexTurn)
    const idx = createMemo(() => extendChatIndex(baseIndex(), indexedLive()))
    createEffect(idx, (v) => {
      indexEffects++
      lastIndex = v
    })
    return dispose
  })
  flush()
  assert.equal(baseRuns, 1)
  assert.equal(indexEffects, 1)
  assert.deepEqual(lastIndex.drafts.get("d-1"), { title: "Shuen", card: "card-1" })

  const origFetch = globalThis.fetch
  let controller!: ReadableStreamDefaultController<Uint8Array>
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.includes("/commands")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
          },
        }),
      )
    }
    if (url.endsWith(`/chats/${convId}`)) {
      return Response.json({
        chat: { id: convId, busy: false, settings: {} },
        nodes: [n0, { ...pending, status: "generated" }],
        head: pending.id,
        next: NodeId.make(3),
        revision: Revision.make("3"),
        settings: {},
        inherited: { model: null },
      })
    }
    return Response.json([])
  }) as typeof fetch

  try {
    const runningRun = run({ kind: "send", input: { text: "check" } })
    while (!controller) await Promise.resolve()

    controller.enqueue(
      sseFrames([
        ["run", { kind: "run", runId: "r-idx" }],
        ["change", { kind: "change", node: pending, head: pending.id, revision: Revision.make("2") }],
      ]),
    )
    await waitUntil(() => registry.get(live)?.view.turn?.id === pending.id)
    flush()
    assert.equal(baseRuns, 1, "starting a pending turn must not rescan committed history")
    assert.equal(indexEffects, 1, "starting a pending turn must not invalidate ChatHistory")

    // Non-indexed tool-end frames must trigger 0 liveIndexTurn updates and 0 ChatHistory invalidations.
    controller.enqueue(
      sseFrames([
        [
          "tool-call",
          { kind: "tool-call", node: pending.id, step: 0, part: 0, toolCallId: "ni-1", name: "docs_read", input: {} },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 0,
            call: {
              toolCallId: "ni-1",
              name: "docs_read",
              input: {},
              status: "completed",
              output: { storage: "inline", value: { title: "Guide" } },
            },
          },
        ],
        [
          "tool-call",
          { kind: "tool-call", node: pending.id, step: 0, part: 1, toolCallId: "ni-2", name: "world_act", input: {} },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 0,
            call: {
              toolCallId: "ni-2",
              name: "world_act",
              input: {},
              status: "completed",
              output: { storage: "inline", value: {} },
            },
          },
        ],
      ]),
    )
    await waitUntil(() => (registry.get(live)?.view.turn?.steps[0]?.parts.length ?? 0) === 2)
    flush()
    assert.equal(registry.get(liveIndexTurn), null, "non-indexed tool-end must not update liveIndexTurn")
    assert.equal(baseRuns, 1, "non-indexed tool-end must not rescan committed history")
    assert.equal(indexEffects, 1, "non-indexed tool-end must not invalidate ChatHistory")

    // Indexed cards_draft replacing committed d-1 (with blob output) must inherit title/card from base.drafts.
    controller.enqueue(
      sseFrames([
        [
          "tool-call",
          {
            kind: "tool-call",
            node: pending.id,
            step: 1,
            part: 0,
            toolCallId: "ix-1",
            name: "cards_draft",
            input: { edit: { draft: "d-1" } },
          },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 1,
            call: {
              toolCallId: "ix-1",
              name: "cards_draft",
              input: { edit: { draft: "d-1" } },
              status: "completed",
              draftId: "d-2",
              output: {
                storage: "blob",
                hash: "0".repeat(64),
                head: "",
                tail: "",
                totalLines: 10,
                byteLength: 100,
              },
            },
          },
        ],
      ]),
    )
    await waitUntil(() => registry.get(liveIndexTurn)?.id === pending.id)
    flush()
    assert.equal(baseRuns, 1, "indexed live tool-end must skip historical turns")
    assert.equal(indexEffects, 2, "indexed live tool-end must update ChatHistory once")
    assert.equal(lastIndex.retired.get("d-1"), "replaced")
    assert.deepEqual(lastIndex.drafts.get("d-2"), { title: "Shuen", card: "card-1" })

    // Another non-indexed tool-end after an indexed tool must STILL trigger 0 updates.
    const snapAfterFirstIndexed = registry.get(liveIndexTurn)
    controller.enqueue(
      sseFrames([
        [
          "tool-call",
          {
            kind: "tool-call",
            node: pending.id,
            step: 1,
            part: 1,
            toolCallId: "ni-3",
            name: "docs_search",
            input: { query: "x" },
          },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 1,
            call: {
              toolCallId: "ni-3",
              name: "docs_search",
              input: { query: "x" },
              status: "completed",
              output: { storage: "inline", value: { hits: [] } },
            },
          },
        ],
      ]),
    )
    await waitUntil(() => (registry.get(live)?.view.turn?.steps[1]?.parts.length ?? 0) === 2)
    flush()
    assert.equal(
      registry.get(liveIndexTurn),
      snapAfterFirstIndexed,
      "non-indexed tool-end after indexed tool must keep liveIndexTurn stable",
    )
    assert.equal(indexEffects, 2, "non-indexed tool-end after indexed tool must not invalidate ChatHistory")

    // Indexed cards_discard and config_apply must update retired and receipts accurately.
    controller.enqueue(
      sseFrames([
        [
          "tool-call",
          {
            kind: "tool-call",
            node: pending.id,
            step: 2,
            part: 0,
            toolCallId: "ix-2",
            name: "cards_discard",
            input: { draft: "d-2" },
          },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 2,
            call: {
              toolCallId: "ix-2",
              name: "cards_discard",
              input: { draft: "d-2" },
              status: "completed",
              output: { storage: "inline", value: { withdrawn: "d-2" } },
            },
          },
        ],
        [
          "tool-call",
          {
            kind: "tool-call",
            node: pending.id,
            step: 2,
            part: 1,
            toolCallId: "ix-3",
            name: "config_apply",
            input: { target: { kind: "pack", id: "pack-1" } },
          },
        ],
        [
          "tool-end",
          {
            kind: "tool-end",
            node: pending.id,
            step: 2,
            call: {
              toolCallId: "ix-3",
              name: "config_apply",
              input: { target: { kind: "pack", id: "pack-1" } },
              status: "completed",
              receiptId: "r-1",
              output: { storage: "inline", value: { receipt: { id: "r-1", targetKind: "pack", targetId: "pack-1" } } },
            },
          },
        ],
      ]),
    )
    await waitUntil(() => (registry.get(liveIndexTurn)?.steps[2]?.parts.length ?? 0) === 2)
    flush()
    assert.equal(baseRuns, 1, "subsequent indexed live tool-ends must still skip historical turns")
    assert.equal(lastIndex.retired.get("d-2"), "withdrawn")
    assert.deepEqual(lastIndex.receipts.get("r-1"), { kind: "pack", id: "pack-1" })

    controller.enqueue(sseFrames([["done", { kind: "done" }]]))
    controller.close()
    await runningRun
  } finally {
    globalThis.fetch = origFetch
    stop()
    resetChat()
  }
})

test("extendChatIndex returns base by reference on no-ops and copies only changed maps", () => {
  const base = chatIndex([
    {
      steps: [
        {
          parts: [
            {
              type: "tool-call",
              call: {
                toolCallId: "c1",
                name: "cards_draft",
                input: { card: { id: "card-a", title: "Alpha" } },
                status: "completed",
                draftId: "d-1",
                output: { storage: "inline", value: { draft: { id: "d-1", title: "Alpha", card: "card-a" } } },
              },
            },
          ],
        },
      ],
    },
  ])

  assert.equal(extendChatIndex(base, null), base)
  assert.equal(extendChatIndex(base, { steps: [] }), base)
  assert.equal(
    extendChatIndex(base, {
      steps: [
        {
          parts: [
            {
              type: "tool-call",
              call: { toolCallId: "n1", name: "docs_read", input: {}, status: "completed" },
            },
          ],
        },
      ],
    }),
    base,
    "non-indexed tools must return base by reference",
  )
  assert.equal(
    extendChatIndex(base, {
      steps: [
        {
          parts: [
            {
              type: "tool-call",
              call: {
                toolCallId: "r1",
                name: "cards_read",
                input: { draft: "d-1" },
                status: "completed",
                output: { storage: "inline", value: { draft: { id: "d-1", title: "Alpha", card: "card-a" } } },
              },
            },
          ],
        },
      ],
    }),
    base,
    "repeating existing draft metadata must return base by reference",
  )

  const withReceipt = extendChatIndex(base, {
    steps: [
      {
        parts: [
          {
            type: "tool-call",
            call: {
              toolCallId: "a1",
              name: "config_apply",
              input: { target: { kind: "pack", id: "p-1" } },
              status: "completed",
              receiptId: "rc-1",
              output: { storage: "inline", value: { receipt: { id: "rc-1", targetKind: "pack", targetId: "p-1" } } },
            },
          },
        ],
      },
    ],
  })
  assert.notEqual(withReceipt, base)
  assert.equal(withReceipt.drafts, base.drafts, "unchanged drafts map must be shared by reference")
  assert.equal(withReceipt.retired, base.retired, "unchanged retired map must be shared by reference")
  assert.notEqual(withReceipt.receipts, base.receipts)
  assert.deepEqual(withReceipt.receipts.get("rc-1"), { kind: "pack", id: "p-1" })
})

test("held revision updates trigger 0 comparing() and canAnalyze re-evaluations across 500 mounted turns", () => {
  resetChat()
  const convId = StoryId.make(500)
  const turns: ChatTurn[] = []
  for (let i = 1; i <= 500; i++) {
    turns.push(makeTurn(i, i === 1 ? null : i - 1))
  }
  registry.set(held, {
    id: convId,
    log: L.of({ nodes: turns, head: turns[turns.length - 1].id }),
    revision: Revision.make("1"),
    settings: {},
    inherited: null,
  })
  flush()

  let comparingEvals = 0
  let grantEvals = 0
  let setComparedFn!: (v: { chat: StoryId; parent: ChatTurn["parent"] } | undefined) => void
  let lastCanAnalyze = false
  const stop = createRoot((dispose) => {
    const h = read(held)
    const conv = createMemo(() => h()?.id)
    const canAnalyze = createMemo(() => Boolean(h() && !h()!.grant))
    const [compared, setCompared] = createSignal<{ chat: StoryId; parent: ChatTurn["parent"] }>()
    setComparedFn = setCompared
    const comparing = (turn: ChatTurn) => {
      comparingEvals++
      if (turn.status === "pending") return false
      const c = compared()
      return c !== undefined && c.parent === turn.parent && c.chat === conv()
    }
    for (const turn of turns) {
      // Three <Show> guards per TurnView reading comparing()
      for (let g = 0; g < 3; g++) {
        const m = createMemo(() => comparing(turn))
        createEffect(m, () => {})
      }
      // Failed-turn analyze guard reading props.canAnalyze
      const gm = createMemo(() => {
        grantEvals++
        return canAnalyze()
      })
      createEffect(gm, (v) => {
        lastCanAnalyze = v
      })
    }
    return dispose
  })
  flush()
  assert.equal(lastCanAnalyze, true)

  // Reset counters after initial mount, then update held revision.
  comparingEvals = 0
  grantEvals = 0
  registry.update(held, (h) => h && { ...h, revision: Revision.make("2") })
  flush()
  assert.equal(comparingEvals, 0, "held revision update must trigger 0 comparing() re-evaluations when not comparing")
  assert.equal(grantEvals, 0, "held revision update must trigger 0 canAnalyze re-evaluations across 500 turns")

  // Even while comparing one parent, held revision updates must still trigger 0 re-evaluations.
  setComparedFn({ chat: convId, parent: NodeId.make(10) })
  flush()
  comparingEvals = 0
  grantEvals = 0
  registry.update(held, (h) => h && { ...h, revision: Revision.make("3") })
  flush()
  assert.equal(comparingEvals, 0, "held revision update must trigger 0 comparing() re-evaluations while comparing")
  assert.equal(grantEvals, 0, "held revision update must trigger 0 canAnalyze re-evaluations while comparing")

  // Setting grant flips canAnalyze to false.
  registry.update(
    held,
    (h) => h && { ...h, grant: { conversation: convId, node: NodeId.make(1), source: StoryId.make(1) } as never },
  )
  flush()
  assert.equal(lastCanAnalyze, false)

  stop()
  resetChat()
})

test("500-turn incremental overlay handles 20 sequential tool-end frames without rescanning history", () => {
  const N = 500
  const committed: ChatTurn[] = []
  for (let i = 1; i <= N; i++) {
    committed.push({
      ...makeTurn(i, i === 1 ? null : i - 1),
      steps: [
        {
          parts: [
            {
              type: "tool-call",
              call: {
                toolCallId: `r-${i}`,
                name: "docs_read",
                input: { id: `doc-${i}` },
                status: "completed",
                output: { storage: "inline", value: { title: `Doc ${i}` } },
              },
            },
          ],
        },
      ],
    })
  }
  const base = chatIndex(committed)
  const liveTurn: ChatLiveTurn = {
    id: NodeId.make(N + 1),
    parent: NodeId.make(N),
    input: { text: "live" },
    status: "pending",
    steps: [{ parts: [] }],
  }

  let prevSnap: ChatLiveTurn | null = null
  let currentIndex = base
  let liveIndexUpdates = 0
  const parts: ChatLiveStep["parts"][number][] = []
  for (let k = 0; k < 20; k++) {
    const isIndexed = k % 5 === 4
    const call: ChatLiveToolCall = isIndexed
      ? {
          toolCallId: `live-${k}`,
          name: "cards_draft",
          input: { card: { id: `lc-${k}`, title: `LC ${k}` } },
          status: "completed" as const,
          draftId: `ld-${k}`,
          output: {
            storage: "inline" as const,
            value: { draft: { id: `ld-${k}`, title: `LC ${k}`, card: `lc-${k}` } },
          },
        }
      : {
          toolCallId: `live-${k}`,
          name: "docs_read",
          input: { id: `ldoc-${k}` },
          status: "completed" as const,
          output: { storage: "inline" as const, value: { title: `LDoc ${k}` } },
        }
    parts.push({ type: "tool-call", call })
    const nextLive: ChatLiveTurn = { ...liveTurn, steps: [{ parts: [...parts] }] }
    if (!sameCompletedTools(prevSnap, nextLive)) {
      prevSnap = nextLive
      liveIndexUpdates++
      currentIndex = extendChatIndex(base, nextLive)
    }
  }
  assert.equal(liveIndexUpdates, 4, "only the 4 indexed tool-end events should update liveIndexTurn")
  assert.equal(currentIndex.drafts.size, 4)
  assert.deepEqual(currentIndex.drafts.get("ld-19"), { title: "LC 19", card: "lc-19" })
})
