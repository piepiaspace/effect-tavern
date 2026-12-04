// Production-built browser harness for reader benchmarks (driven by test/bench-reader.ts via CDP).
// Mounts the real <App /> with an in-memory scripted transport (zero server/disk latency) and exposes
// `window.__bench` helpers so the CDP driver can snapshot Performance.getMetrics around each operation.
import { render } from "@solidjs/web"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
import { App } from "../src/App.tsx"
import { reading } from "../src/reading.ts"
import {
  apply,
  card,
  cards,
  clear,
  draft,
  log,
  registry,
  stories,
  tabs,
  type Page,
  type StoryRow,
} from "../src/store.ts"
import { BENCH_CARD_ID, benchCardView, benchStoryRows, buildBenchStory, type BenchStory } from "./bench-corpus.ts"
import "../src/app.css"

const counts = [1, 25, 50, 100, 200, 500]
const storyMap = new Map<number, BenchStory>()
const rows: StoryRow[] = benchStoryRows(counts)
counts.forEach((n, idx) => {
  const storyIdNum = idx + 1
  storyMap.set(storyIdNum, buildBenchStory(n, storyIdNum))
})

const view = benchCardView()
let activeStoryNum = 1

const listing = () => ({
  current: storyMap.get(activeStoryNum)?.storyId ?? null,
  stories: rows,
})

// Scripted in-memory fetch: instant response so we measure pure client mounting & rendering cost.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  const headerStory = new Headers(init?.headers).get("x-tavern-story")
  const storyNum = headerStory ? Number(headerStory) : activeStoryNum

  if (method === "PUT" && path.startsWith("/stories/")) {
    const id = Number(path.slice("/stories/".length))
    if (Number.isFinite(id) && storyMap.has(id)) activeStoryNum = id
    return Response.json(listing())
  }
  if (method === "GET" && path === "/nodes") {
    const s = storyMap.get(storyNum)
    return Response.json(s ? s.snapshot : { nodes: [], head: null, next: 1 })
  }
  if (method === "GET" && path === "/card") return Response.json(view)
  if (method === "GET" && path === "/turn") return new Response(null, { status: 204 })
  if (method === "GET" && path.startsWith("/stories")) return Response.json(listing())
  if (method === "GET" && path === "/cards") return Response.json([{ ...view, origin: { via: "file" } }])
  return Response.json([])
}) as typeof fetch

// Initial state: reader mounted on empty story (no nodes), ready to switch into any benchmark story.
registry.set(cards, [{ ...view, origin: { via: "file" } }] as never)
registry.set(card, view)
registry.set(stories, { current: null, stories: rows })
registry.set(log, L.of<TimelineNode>())
registry.set(tabs, {
  list: [{ id: 1, story: null, card: BENCH_CARD_ID, page: "reader", under: [] }],
  active: 1,
})

render(() => <App />, document.getElementById("root")!)

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
const twoFrames = async () => {
  await nextFrame()
  await nextFrame()
}

// Track Long Tasks (>50ms) during scroll bursts via PerformanceObserver
let longTasks = 0
let longTaskMaxMs = 0
let observingLongTasks = false
if (typeof PerformanceObserver !== "undefined") {
  try {
    const po = new PerformanceObserver((list) => {
      if (!observingLongTasks) return
      for (const entry of list.getEntries()) {
        longTasks++
        if (entry.duration > longTaskMaxMs) longTaskMaxMs = entry.duration
      }
    })
    po.observe({ type: "longtask", buffered: false })
  } catch {
    // longtask observer not supported
  }
}

const ensureStoryRow = (story: BenchStory, label: string) => {
  if (!rows.some((r) => r.id === story.storyId)) {
    rows.push({
      id: story.storyId,
      card: BENCH_CARD_ID,
      title: label,
      starred: false,
      pack: null,
      persona: null,
      updated: 1_700_000_000_000 + Number(story.storyId) * 1000,
      turns: story.turns,
      last: null,
      busy: null,
    })
  }
}

const storyIdForCount = (count: number): BenchStory => {
  for (const s of storyMap.values()) {
    if (s.turns === count && s.mediaCount === 0) return s
  }
  const extraId = storyMap.size + 1
  const created = buildBenchStory(count, extraId)
  storyMap.set(extraId, created)
  ensureStoryRow(created, `基准故事 ${count} 轮`)
  return created
}

const mediaStoryFor = (turns: number, mediaCount: number): BenchStory => {
  for (const s of storyMap.values()) {
    if (s.turns === turns && s.mediaCount === mediaCount) return s
  }
  const extraId = storyMap.size + 1
  const created = buildBenchStory(turns, extraId, 313_000 + turns * 100 + mediaCount, {
    mediaCount,
    withAltBranch: false,
  })
  storyMap.set(extraId, created)
  ensureStoryRow(created, `多媒体故事 ${turns} 轮 (${mediaCount} 图)`)
  return created
}

const setPage = (next: Page) => {
  registry.update(tabs, (s) => ({
    ...s,
    list: s.list.map((t) => (t.id === s.active ? { ...t, page: next } : t)),
  }))
}

const STREAM_CHUNKS = [
  "江面上的雾气又浓了几分，",
  "**“船老大还没吹哨，”**她侧过头听着远处水声，",
  "指尖在栏杆的铁锈上轻轻一划。",
  "\n\n*“再等半刻钟，”*你把提灯往石阶边挪了半尺，",
  "橘黄的光晕在湿滑的青石板上拖出一道长影，",
  "连同账本边缘那行几乎褪色的墨迹一起照亮。\n\n",
]

declare global {
  interface Window {
    __bench: {
      ready: () => Promise<boolean>
      clear: () => Promise<void>
      openStory: (count: number) => Promise<{ openMs: number; sections: number }>
      appendTurn: (count: number) => Promise<{ appendMs: number; sections: number }>
      checkoutBranch: (count: number) => Promise<{ checkoutMs: number; sections: number }>
      openTimeline: () => Promise<{ timelineMs: number; cells: number; svgPaths: number }>
      closeTimeline: () => Promise<void>
      openMediaStory: (
        turns: number,
        mediaCount: number,
      ) => Promise<{ openMs: number; sections: number; frames: number; canvases: number; imgs: number }>
      streamBurst: (frames?: number) => Promise<{
        totalMs: number
        avgFrameMs: number
        maxFrameMs: number
        longTasks: number
      }>
      scrollBurst: (steps?: number) => Promise<{
        totalMs: number
        maxFrameMs: number
        longTasks: number
        longTaskMaxMs: number
      }>
    }
  }
}

window.__bench = {
  ready: async () => {
    await twoFrames()
    return Boolean(document.querySelector(".scroll"))
  },
  clear: async () => {
    setPage("reader")
    clear()
    await reading.activate(null)
    await twoFrames()
  },
  openStory: async (count: number) => {
    setPage("reader")
    const target = storyIdForCount(count)
    const t0 = performance.now()
    await reading.activate(target.storyId)
    await twoFrames()
    const openMs = performance.now() - t0
    const sections = document.querySelectorAll("main > section").length
    return { openMs, sections }
  },
  appendTurn: async (count: number) => {
    const target = storyIdForCount(count)
    const node = target.nextAppendNode
    const t0 = performance.now()
    apply({ kind: "change", node, head: node.id })
    await twoFrames()
    const appendMs = performance.now() - t0
    const sections = document.querySelectorAll("main > section").length
    return { appendMs, sections }
  },
  checkoutBranch: async (count: number) => {
    const target = storyIdForCount(count)
    if (target.altBranchHead === null || target.snapshot.head === null) {
      return { checkoutMs: 0, sections: document.querySelectorAll("main > section").length }
    }
    const t0 = performance.now()
    apply({ kind: "change", head: target.altBranchHead })
    await twoFrames()
    const checkoutMs = performance.now() - t0
    const sections = document.querySelectorAll("main > section").length
    // Restore original head for subsequent measurements
    apply({ kind: "change", head: target.snapshot.head })
    await twoFrames()
    return { checkoutMs, sections }
  },
  openTimeline: async () => {
    const t0 = performance.now()
    setPage("timeline")
    await twoFrames()
    // Lazy Timeline chunk resolves asynchronously on first open; wait until `.timeline .plot` mounts
    for (let i = 0; i < 30 && !document.querySelector(".timeline .plot"); i++) {
      await nextFrame()
    }
    await nextFrame()
    const timelineMs = performance.now() - t0
    const cells = document.querySelectorAll(".timeline .cell").length
    const svgPaths = document.querySelectorAll(".timeline .plot svg path").length
    return { timelineMs, cells, svgPaths }
  },
  closeTimeline: async () => {
    setPage("reader")
    await twoFrames()
  },
  openMediaStory: async (turns: number, mediaCount: number) => {
    setPage("reader")
    const target = mediaStoryFor(turns, mediaCount)
    const t0 = performance.now()
    await reading.activate(target.storyId)
    await twoFrames()
    const openMs = performance.now() - t0
    const sections = document.querySelectorAll("main > section").length
    const frames = document.querySelectorAll(".media-frame").length
    const canvases = document.querySelectorAll("canvas.media-field").length
    const imgs = document.querySelectorAll("img.media-img").length
    return { openMs, sections, frames, canvases, imgs }
  },
  streamBurst: async (frameCount = 24) => {
    const head = registry.get(log).head
    registry.set(draft, { parent: head, input: { text: "继续往前走。" }, text: "" })
    apply({ kind: "stage", phase: "narrate" })
    await twoFrames()
    longTasks = 0
    longTaskMaxMs = 0
    observingLongTasks = true
    let maxFrameMs = 0
    const t0 = performance.now()
    let prev = t0
    for (let i = 0; i < frameCount; i++) {
      const chunk = STREAM_CHUNKS[i % STREAM_CHUNKS.length]
      registry.update(draft, (d) => (d ? { ...d, text: d.text + chunk } : d))
      await nextFrame()
      const now = performance.now()
      const dt = now - prev
      if (dt > maxFrameMs) maxFrameMs = dt
      prev = now
    }
    await nextFrame()
    observingLongTasks = false
    const totalMs = performance.now() - t0
    clear()
    await twoFrames()
    return { totalMs, avgFrameMs: totalMs / frameCount, maxFrameMs, longTasks }
  },
  scrollBurst: async (steps = 12) => {
    const scroller = document.querySelector<HTMLElement>(".scroll")!
    const stepPx = Math.max(400, Math.round(scroller.clientHeight * 0.85))
    longTasks = 0
    longTaskMaxMs = 0
    observingLongTasks = true
    let maxFrameMs = 0
    const t0 = performance.now()
    let prev = t0
    for (let i = 0; i < steps; i++) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop - stepPx)
      await nextFrame()
      const now = performance.now()
      const dt = now - prev
      if (dt > maxFrameMs) maxFrameMs = dt
      prev = now
    }
    await nextFrame()
    observingLongTasks = false
    const totalMs = performance.now() - t0
    return { totalMs, maxFrameMs, longTasks, longTaskMaxMs }
  },
}
