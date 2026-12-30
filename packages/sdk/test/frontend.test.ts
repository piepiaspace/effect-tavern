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
  committedTurn,
  historyDelta,
  lightboxItem,
  mountFrontendHost,
  projectFrontendSnapshot,
  type FrontendControlSignal,
  type FrontendFrame,
  type FrontendRpcCall,
  type FrontendSnapshot,
  type MadeForTurn,
  type TurnAudio,
  type TurnIllustration,
  type TurnMedia,
  ViewSpec,
} from "@effect-tavern/sdk/frontend"
import type {
  TurnAudio as HostTurnAudio,
  TurnIllustration as HostTurnIllustration,
} from "@effect-tavern/sdk/frontend/host"
import type { TimelineNode } from "@effect-tavern/sdk/story"
import { frame } from "./support.ts"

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
        state: null,
        derived: null,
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
  await waitUntil(() => fills.length >= 2)
  assert.deepEqual(fills, ["status:polish", "snap:polish:XYZW"], "one frame, told once")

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

  // 5. Same frame: pushSnapshot("A") -> pushDraft("A") -> pushDraftText("AB") -> guest never reverts to "A"
  fills.length = 0
  const draftA = makeSnap("A", "r.5", "narrate").draft!
  host.pushSnapshot("update", makeSnap("A", "r.5", "narrate"))
  host.pushDraft(draftA)
  host.pushDraftText("run-1", "AB")
  await waitUntil(() => fills.length >= 1)
  assert.deepEqual(fills, ["snap:narrate:AB"])

  // 6. pushComposer("new", "n") -> guest resync preserves composer (never reverts to "")
  host.close()
})

test("randomized interleavings of snapshot, draft, draftText, status, composer, and resync always converge to desired state", async () => {
  const view = Schema.decodeUnknownSync(ViewSpec)({
    id: "fuzz",
    history: 5,
    html: "<div></div>",
    script: `
      tavern.subscribe((s) => {
        tavern.fill(JSON.stringify({
          phase: s.status.phase,
          draft: s.draft ? { runId: s.draft.runId, text: s.draft.text } : null,
          composer: s.composer ?? null,
        }))
      })
    `,
  })
  const mkDraft = (runId: string, text: string, phase: "narrate" | "polish" = "narrate") => ({
    runId,
    parentId: null,
    targetNumber: 1,
    input: { text: "hi" },
    nodeId: null,
    state: null,
    derived: null,
    phase,
    text,
    events: [],
    told: [],
  })
  const mkSnap = (
    rev: number,
    phase: "idle" | "narrate" | "polish",
    draft: ReturnType<typeof mkDraft> | null,
    composer: { text: string; note: string },
  ): FrontendSnapshot =>
    projectFrontendSnapshot({
      view,
      latest: true,
      interactive: true,
      status: { phase, busy: phase !== "idle", streaming: phase === "narrate", runId: draft?.runId ?? null },
      revision: `r.${rev}`,
      state: { step: rev },
      turn: null,
      history: [],
      composer,
      draft,
    })

  let lastState: {
    phase: string
    draft: { runId: string; text: string } | null
    composer: { text: string; note: string } | null
  } | null = null
  let wake: (() => void) | undefined
  const waitForState = (expected: unknown, label: string) =>
    new Promise<void>((resolve, reject) => {
      const want = JSON.stringify(expected)
      const deadline = setTimeout(
        () => reject(new Error(`${label}: expected ${want}, got ${JSON.stringify(lastState)}`)),
        1000,
      )
      const check = () => {
        if (JSON.stringify(lastState) === want) {
          clearTimeout(deadline)
          resolve()
        } else {
          wake = check
        }
      }
      check()
    })

  let rev = 1
  let wantPhase: "idle" | "narrate" | "polish" = "narrate"
  let wantDraft: ReturnType<typeof mkDraft> | null = mkDraft("r1", "A", "narrate")
  let wantComposer = { text: "", note: "" }

  const initial = mkSnap(rev, wantPhase, wantDraft, wantComposer)
  const f = frame(buildFrontendDocument({ view, snapshot: initial }))
  const host = mountFrontendHost(f.element, {
    viewId: view.id,
    history: 5,
    initialSnapshot: initial,
    onFill: ({ text }) => {
      lastState = JSON.parse(text ?? "null")
      const fn = wake
      wake = undefined
      fn?.()
    },
  })
  f.load()

  // Deterministic PRNG (mulberry32)
  let seed = 0x348c0de
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]

  // Explicit composer + resync check first
  wantComposer = { text: "new", note: "n" }
  host.pushComposer(wantComposer.text, wantComposer.note)
  // A story snapshot captured before the edit can arrive in the same animation frame.
  host.pushSnapshot("update", initial)
  await waitForState(
    { phase: wantPhase, draft: { runId: wantDraft.runId, text: wantDraft.text }, composer: wantComposer },
    "composer update",
  )
  lastState = null
  f.port()!.postMessage({ kind: "resync" })
  await waitForState(
    { phase: wantPhase, draft: { runId: wantDraft.runId, text: wantDraft.text }, composer: wantComposer },
    "resync after composer",
  )

  // 40 randomized multi-op frames
  const phases = ["idle", "narrate", "polish"] as const
  const runs = ["r1", "r2"] as const
  for (let step = 0; step < 40; step++) {
    const ops = 1 + Math.floor(rand() * 4)
    let mutated = false
    for (let k = 0; k < ops; k++) {
      const kind = Math.floor(rand() * 6)
      if (kind === 0) {
        rev++
        wantPhase = pick(phases)
        wantDraft =
          rand() < 0.7 ? mkDraft(pick(runs), `s${step}_${k}`, wantPhase === "polish" ? "polish" : "narrate") : null
        wantComposer = { text: `c${step}`, note: `n${k}` }
        host.pushSnapshot("update", mkSnap(rev, wantPhase, wantDraft, wantComposer))
        mutated = true
      } else if (kind === 1) {
        wantDraft = rand() < 0.75 ? mkDraft(pick(runs), `d${step}_${k}`) : null
        host.pushDraft(wantDraft)
        mutated = true
      } else if (kind === 2 && wantDraft) {
        const nextText: string = rand() < 0.7 ? wantDraft.text + `_${k}` : `reset_${step}_${k}`
        wantDraft = { ...wantDraft, text: nextText }
        host.pushDraftText(wantDraft.runId, nextText)
        mutated = true
      } else if (kind === 3) {
        wantPhase = pick(phases)
        host.pushStatus({
          phase: wantPhase,
          busy: wantPhase !== "idle",
          streaming: wantPhase === "narrate",
          runId: wantDraft?.runId ?? null,
        })
        mutated = true
      } else if (kind === 4) {
        wantComposer = { text: `typed_${step}_${k}`, note: `note_${k}` }
        host.pushComposer(wantComposer.text, wantComposer.note)
        mutated = true
      } else {
        f.port()!.postMessage({ kind: "resync" })
        mutated = true
      }
    }
    if (!mutated) continue
    await waitForState(
      {
        phase: wantPhase,
        draft: wantDraft ? { runId: wantDraft.runId, text: wantDraft.text } : null,
        composer: wantComposer,
      },
      `step ${step}`,
    )
  }
  host.close()
})

test("earlier() prepends fetched turns even when an update delta flushes before its ack", async () => {
  const histView = Schema.decodeUnknownSync(ViewSpec)({
    id: "hist",
    surface: "stream",
    history: 1,
    html: "<div></div>",
    script: `
      window.__earlier = () => tavern.earlier(1).then((entries) => ({
        returned: entries.map((e) => e.id),
        history: (tavern.current.history || []).map((e) => e.id),
      }))
    `,
  })
  const turn = (id: number) => ({
    id,
    parentId: id === 1 ? null : id - 1,
    number: id,
    siblings: [id],
    input: { text: `in-${id}` },
    prose: `prose-${id}`,
    proseStatus: "generated" as const,
    theaters: {},
    told: [],
    events: [],
    sources: [],
    illustrations: [],
    audio: [],
  })
  const mkSnap = (ids: number[], rev: string): FrontendSnapshot =>
    projectFrontendSnapshot({
      view: histView,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      revision: rev,
      state: {},
      turn: null,
      history: ids.map(turn),
    })

  const initial = mkSnap([1, 2], "r.1")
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
  const host = mountFrontendHost(element, {
    viewId: histView.id,
    history: 1,
    initialSnapshot: initial,
  })
  for (const [, body] of buildFrontendDocument({ view: histView, snapshot: initial }).matchAll(
    /<script[^>]*>([\s\S]*?)<\/script>/g,
  )) {
    runInNewContext(body, page)
  }
  loaded?.()
  const runEarlier = page.__earlier as () => Promise<{ returned: number[]; history: number[] }>

  // Queue an update snapshot (1,2 -> 1,2,3) before earlier() runs so drainToPort flushes the delta
  // right ahead of earlier()'s ack.
  host.pushSnapshot("update", mkSnap([1, 2, 3], "r.2"))
  const res = await runEarlier()
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { returned: [1], history: [1, 2, 3] })
  host.close()
})

test("a turn's made pictures and sound carry the page's address of each, and one that has none carries no src", () => {
  const made = (itemId: string, agent: string, ext: string) => ({
    kind: "generated" as const,
    itemId,
    agent,
    hash: `h-${itemId}`,
    ext,
    url: `/__media/h-${itemId}.${ext}`,
    label: itemId,
  })
  const node = {
    id: 1,
    parent: null,
    prose: "One.\n\nTwo.",
    proseStatus: "generated",
    theater: {},
    media: {
      illustrations: [
        { catalog: "cg", id: "lamp", afterParagraph: 1 },
        { ...made("p1", "companion:illustrator", "png"), afterParagraph: 2, aspect: "3/2" },
      ],
      audio: [made("s1", "companion:voice", "mp3")],
    },
  } as unknown as TimelineNode
  const asked: string[] = []
  const media: TurnMedia = {
    catalogs: [{ id: "cg", items: [{ id: "lamp", label: "The lamp" }] }],
    address: (path) => {
      asked.push(path)
      return path.endsWith(".png") ? `https://app.test${path}` : undefined
    },
  }
  const turn = committedTurn(node, 1, [1], media)
  const illustrations: readonly TurnIllustration[] = turn.illustrations
  const audio: readonly TurnAudio[] = turn.audio
  assert.deepEqual(illustrations, [
    { kind: "catalog", catalog: "cg", id: "lamp", afterParagraph: 1, label: "The lamp" },
    {
      kind: "generated",
      itemId: "p1",
      agent: "companion:illustrator",
      hash: "h-p1",
      label: "p1",
      src: "https://app.test/__media/h-p1.png",
      afterParagraph: 2,
      aspect: "3/2",
    },
  ])
  const sound: MadeForTurn = { itemId: "s1", agent: "companion:voice", hash: "h-s1", label: "s1" }
  assert.deepEqual(audio, [sound])
  assert.deepEqual(asked, ["/__media/h-p1.png", "/__media/h-s1.mp3"])
  const sameTypes: [readonly HostTurnIllustration[], readonly HostTurnAudio[]] = [illustrations, audio]
  assert.equal(sameTypes.length, 2)

  // an item gone from the turn amends that turn alone
  const without = committedTurn({ ...node, media: { audio: node.media!.audio! } }, 1, [1], media)
  assert.deepEqual(historyDelta([turn], [without], "r.1", "r.2"), {
    from: "r.1",
    to: "r.2",
    dropped: [],
    amended: [without],
    added: [],
  })

  // the lightbox: a catalog's item by its catalog, a made picture by its role, on the turn or anywhere in the history
  const snapshot: FrontendSnapshot = {
    ...snapshotAt(1, "r.1"),
    media: { portraits: {}, catalogs: { cg: { lamp: { id: "lamp", label: "The lamp", src: "/lamp.webp" } } } },
    turn: null,
    history: [turn],
  }
  assert.deepEqual(lightboxItem(snapshot, "cg", "lamp"), { src: "/lamp.webp", label: "The lamp" })
  const picture = { src: "https://app.test/__media/h-p1.png", label: "p1", aspect: "3/2" }
  assert.deepEqual(lightboxItem(snapshot, "companion:illustrator", "p1"), picture)
  assert.deepEqual(lightboxItem({ ...snapshot, history: [], turn }, "companion:illustrator", "p1"), picture)
  assert.equal(lightboxItem(snapshot, "companion:voice", "p1"), undefined, "another role's")
  assert.equal(lightboxItem(snapshot, "companion:voice", "s1"), undefined, "a sound is no picture")
  assert.equal(lightboxItem({ ...snapshot, history: [without] }, "companion:illustrator", "p1"), undefined, "taken off")
})
