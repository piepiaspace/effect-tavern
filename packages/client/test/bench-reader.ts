// Automated reader performance benchmark (#290, reusable for any reader / markdown / DOM perf work).
// Not wired into `vp run verify` (perf timings depend on host load); run manually before and after perf changes.
//
// Two layers:
//   1. Pure-JS micro-benchmarks: markdown `blocks()` + `parse()`, and `versions()` across the reading line.
//   2. Browser E2E (Headless Chrome + CDP): builds `test/bench-reader-app.tsx` as a production Solid bundle (no
//      diagnostics hooks, minified, zero-latency in-memory fetch) and measures open-story, append-turn, scroll-burst,
//      and CDP `Performance.getMetrics` deltas (Script, Recalc, Layout, LayoutCount, Nodes, JSHeapUsedSize).
//
// Usage (from packages/client):
//   bun test/bench-reader.ts
//   bun test/bench-reader.ts --counts 1,25,100,200 --runs 5 --profile all|desktop|mobile-4x
//   bun test/bench-reader.ts --micro-only
//   bun test/bench-reader.ts --save /tmp/reader-baseline.json
//   bun test/bench-reader.ts --compare /tmp/reader-baseline.json
//   CHROME=/path/to/chrome bun test/bench-reader.ts
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { build } from "vite-plus"
import solid from "@solidjs/vite-plugin"
import Icons from "unplugin-icons/vite"
import { FileSystemIconLoader } from "unplugin-icons/loaders"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { blocks, parse } from "../src/markdown.ts"
import { versions } from "../src/record.ts"
import { buildBenchStory } from "./bench-corpus.ts"

// ── CLI args ──

type ProfileName = "desktop" | "mobile-4x"

const args = process.argv.slice(2)
const argOf = (flag: string): string | undefined => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}
const counts = (argOf("--counts") ?? "1,25,50,100,200,500")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0)
const runs = Math.max(1, Number(argOf("--runs") ?? "5"))
const profileArg = argOf("--profile") ?? "all"
const profiles: ProfileName[] = profileArg === "all" ? ["desktop", "mobile-4x"] : ([profileArg] as ProfileName[])
const savePath = argOf("--save")
const comparePath = argOf("--compare")
const microOnly = args.includes("--micro-only")

// ── Stats helpers ──

const sorted = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)
const median = (xs: readonly number[]): number => {
  const s = sorted(xs)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}
const p95 = (xs: readonly number[]): number => {
  const s = sorted(xs)
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]
}
const fmt = (n: number, digits = 1) => n.toFixed(digits)
const deltaStr = (cur: number, base: number | undefined): string => {
  if (base === undefined || base === 0) return ""
  const pct = ((cur - base) / base) * 100
  const sign = pct > 0 ? "+" : ""
  return ` (${sign}${pct.toFixed(0)}%)`
}

// ── Result schema ──

interface MicroRow {
  turns: number
  totalNodes: number
  markdownMs: number
  versionsMs: number
}

interface E2ERow {
  turns: number
  openMs: number
  openP95Ms: number
  scriptMs: number
  recalcMs: number
  layoutMs: number
  layoutCount: number
  nodes: number
  heapMB: number
  appendMs: number
  checkoutMs: number
  timelineMs: number
  timelineCells: number
  scrollMaxFrameMs: number
  scrollLongTasks: number
}

interface MediaBenchRow {
  turns: number
  mediaCount: number
  openMs: number
  scriptMs: number
  nodes: number
  frames: number
  canvases: number
  imgs: number
  heapMB: number
  scrollMaxFrameMs: number
  scrollLongTasks: number
}

interface StreamBenchRow {
  baseTurns: number
  frames: number
  avgFrameMs: number
  maxFrameMs: number
  layoutCount: number
  longTasks: number
}

interface ProfileReport {
  rows: E2ERow[]
  media: MediaBenchRow
  stream: StreamBenchRow
}

interface BenchReport {
  timestamp: string
  counts: number[]
  runs: number
  micro: MicroRow[]
  e2e: Partial<Record<ProfileName, ProfileReport>>
}

// ── Layer 1: Pure-JS micro-benchmarks ──

const runMicro = (): MicroRow[] => {
  const out: MicroRow[] = []
  for (const n of counts) {
    const story = buildBenchStory(n)
    const log = L.of(story.snapshot)
    const line = L.path(log)

    // Warmup
    for (const node of line) {
      for (const b of blocks(node.prose)) parse(b)
      versions(log, node)
    }

    const mdSamples: number[] = []
    const verSamples: number[] = []
    for (let r = 0; r < runs; r++) {
      const t0 = performance.now()
      for (const node of line) {
        for (const b of blocks(node.prose)) parse(b)
      }
      mdSamples.push(performance.now() - t0)

      const t1 = performance.now()
      const byParent = new Map<(typeof line)[number]["parent"], (typeof line)[number][]>()
      for (const n of log.nodes.values()) {
        const b = byParent.get(n.parent)
        if (b) b.push(n)
        else byParent.set(n.parent, [n])
      }
      for (const b of byParent.values()) {
        if (b.length > 1) b.sort((a, c) => a.id - c.id)
      }
      for (const node of line) {
        versions(log, node, byParent.get(node.parent))
      }
      verSamples.push(performance.now() - t1)
    }

    out.push({
      turns: n,
      totalNodes: log.nodes.size,
      markdownMs: median(mdSamples),
      versionsMs: median(verSamples),
    })
  }
  return out
}

// ── Layer 2: Production bundle + Headless Chrome CDP driver ──

const buildProductionHarness = async (): Promise<{ dir: string; html: string }> => {
  const outDir = await mkdtemp(join(tmpdir(), "tavern-bench-"))
  await build({
    configFile: false,
    plugins: [
      solid(), // Production Solid build: NO observe/dev diagnostics overhead
      Icons({
        compiler: "solid",
        customCollections: {
          lobe: FileSystemIconLoader(join(process.cwd(), "node_modules/@lobehub/icons-static-svg/icons")),
        },
      }),
    ],
    build: {
      lib: {
        entry: resolve(import.meta.dirname, "bench-reader-app.tsx"),
        name: "BenchApp",
        formats: ["iife"],
        fileName: () => "bench.js",
      },
      outDir,
      minify: true,
    },
    logLevel: "error",
  })
  const css = (
    await Promise.all(
      (await readdir(outDir)).filter((f) => f.endsWith(".css")).map((f) => readFile(join(outDir, f), "utf8")),
    )
  ).join("\n")
  const js = (await readFile(join(outDir, "bench.js"), "utf8")).replaceAll("</script", "<\\/script")
  const htmlPath = join(outDir, "index.html")
  await writeFile(
    htmlPath,
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><div id="root"></div><script>try{localStorage.setItem("locale","zh-CN")}catch{}</script><script>${js}</script>`,
  )
  return { dir: outDir, html: htmlPath }
}

const readWsUrl = async (stderr: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stderr.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/)
      if (m?.[1]) return m[1]
    }
  } finally {
    reader.releaseLock()
  }
  throw new Error(`headless Chrome closed before printing DevTools URL:\n${buf}`)
}

interface CdpSession {
  call: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  evalJson: <T>(expr: string) => Promise<T>
  metrics: () => Promise<Record<string, number>>
  close: () => void
}

const connectCdp = async (wsUrl: string, profile: ProfileName, targetUrl: string): Promise<CdpSession> => {
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res()
    ws.onerror = () => rej(new Error(`failed to connect to ${wsUrl}`))
  })
  let msgId = 0
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data)) as {
      id?: number
      method?: string
      params?: Record<string, unknown>
      sessionId?: string
      result?: Record<string, unknown>
      error?: unknown
    }
    if (msg.method === "Fetch.requestPaused" && msg.params) {
      const requestId = msg.params["requestId"] as string
      const req = msg.params["request"] as { url?: string } | undefined
      const m = /scene-(\d+)\.svg/.exec(req?.url ?? "")
      const body = Buffer.from(makeBenchSvg(m ? Number(m[1]) : 0), "utf8").toString("base64")
      void send(
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "Content-Type", value: "image/svg+xml" },
            { name: "Access-Control-Allow-Origin", value: "*" },
            { name: "Cache-Control", value: "no-store" },
          ],
          body,
        },
        msg.sessionId,
      )
      return
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)))
      else p.resolve(msg.result ?? {})
    }
  }
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((res, rej) => {
      const id = ++msgId
      pending.set(id, { resolve: res, reject: rej })
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })

  const targets = (await send("Target.getTargets")) as { targetInfos: { type: string; targetId: string }[] }
  const pageTarget = targets.targetInfos.find((t) => t.type === "page")
  if (!pageTarget) throw new Error("no page target in headless Chrome")
  const attached = (await send("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true })) as {
    sessionId: string
  }
  const sid = attached.sessionId
  const call = (method: string, params: Record<string, unknown> = {}) => send(method, params, sid)

  const mobile = profile === "mobile-4x"
  await call("Emulation.setDeviceMetricsOverride", {
    width: mobile ? 390 : 1280,
    height: mobile ? 844 : 800,
    deviceScaleFactor: mobile ? 2 : 1,
    mobile,
  })
  if (mobile) {
    await call("Emulation.setCPUThrottlingRate", { rate: 4 })
  }
  await call("Emulation.setFocusEmulationEnabled", { enabled: true })
  await call("Fetch.enable", { patterns: [{ urlPattern: "https://bench.invalid/media/*" }] })
  await call("Performance.enable")
  await call("Page.navigate", { url: targetUrl })

  const evalJson = async <T>(expr: string): Promise<T> => {
    const res = (await call("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: unknown }
    if (res.exceptionDetails) {
      throw new Error(`Runtime.evaluate failed: ${JSON.stringify(res.exceptionDetails)}`)
    }
    return res.result?.value as T
  }

  const metrics = async (): Promise<Record<string, number>> => {
    const res = (await call("Performance.getMetrics")) as { metrics: { name: string; value: number }[] }
    const map: Record<string, number> = {}
    for (const m of res.metrics) map[m.name] = m.value
    return map
  }

  // Wait until window.__bench is booted
  for (let i = 0; i < 100; i++) {
    const ok = await evalJson<boolean>("Boolean(window.__bench)")
    if (ok) break
    await Bun.sleep(50)
  }
  await evalJson<boolean>("window.__bench.ready()")

  return { call, evalJson, metrics, close: () => ws.close() }
}

const runE2EProfile = async (chrome: string, targetUrl: string, profile: ProfileName): Promise<ProfileReport> => {
  const browser = Bun.spawn([chrome, "--headless=new", "--disable-gpu", "--remote-debugging-port=0", "about:blank"], {
    stdout: "ignore",
    stderr: "pipe",
  })
  let cdp: CdpSession | undefined
  try {
    const wsUrl = await readWsUrl(browser.stderr)
    cdp = await connectCdp(wsUrl, profile, targetUrl)
    const gc = async () => {
      try {
        await cdp!.call("HeapProfiler.collectGarbage")
      } catch {
        // ignore if unsupported
      }
    }
    const rows: E2ERow[] = []

    // Warmup lazy Timeline chunk once outside timed runs so timelineOpen measures render cost, not first dynamic import.
    await cdp.evalJson("window.__bench.openStory(1)")
    await cdp.evalJson("window.__bench.openTimeline()")
    await cdp.evalJson("window.__bench.closeTimeline()")

    for (const n of counts) {
      // Warmup
      await cdp.evalJson("window.__bench.clear()")
      await cdp.evalJson(`window.__bench.openStory(${n})`)

      const openSamples: number[] = []
      const scriptSamples: number[] = []
      const recalcSamples: number[] = []
      const layoutSamples: number[] = []
      const layoutCountSamples: number[] = []
      const nodesSamples: number[] = []
      const heapSamples: number[] = []
      const appendSamples: number[] = []
      const checkoutSamples: number[] = []
      const timelineSamples: number[] = []
      const timelineCellsSamples: number[] = []

      for (let r = 0; r < runs; r++) {
        await cdp.evalJson("window.__bench.clear()")
        await gc()
        const before = await cdp.metrics()
        const opened = await cdp.evalJson<{ openMs: number; sections: number }>(`window.__bench.openStory(${n})`)
        const after = await cdp.metrics()

        openSamples.push(opened.openMs)
        scriptSamples.push(((after["ScriptDuration"] ?? 0) - (before["ScriptDuration"] ?? 0)) * 1000)
        recalcSamples.push(((after["RecalcStyleDuration"] ?? 0) - (before["RecalcStyleDuration"] ?? 0)) * 1000)
        layoutSamples.push(((after["LayoutDuration"] ?? 0) - (before["LayoutDuration"] ?? 0)) * 1000)
        layoutCountSamples.push((after["LayoutCount"] ?? 0) - (before["LayoutCount"] ?? 0))
        nodesSamples.push(after["Nodes"] ?? 0)
        heapSamples.push((after["JSHeapUsedSize"] ?? 0) / (1024 * 1024))

        if (n >= 25) {
          const checked = await cdp.evalJson<{ checkoutMs: number; sections: number }>(
            `window.__bench.checkoutBranch(${n})`,
          )
          checkoutSamples.push(checked.checkoutMs)

          const tl = await cdp.evalJson<{ timelineMs: number; cells: number; svgPaths: number }>(
            "window.__bench.openTimeline()",
          )
          timelineSamples.push(tl.timelineMs)
          timelineCellsSamples.push(tl.cells)
          await cdp.evalJson("window.__bench.closeTimeline()")
        }

        const appended = await cdp.evalJson<{ appendMs: number; sections: number }>(`window.__bench.appendTurn(${n})`)
        appendSamples.push(appended.appendMs)
      }

      // Measure scroll burst once on the mounted story (meaningful for n >= 25)
      const scroll =
        n >= 25
          ? await cdp.evalJson<{ totalMs: number; maxFrameMs: number; longTasks: number; longTaskMaxMs: number }>(
              "window.__bench.scrollBurst(12)",
            )
          : { totalMs: 0, maxFrameMs: 0, longTasks: 0, longTaskMaxMs: 0 }

      rows.push({
        turns: n,
        openMs: median(openSamples),
        openP95Ms: p95(openSamples),
        scriptMs: median(scriptSamples),
        recalcMs: median(recalcSamples),
        layoutMs: median(layoutSamples),
        layoutCount: Math.round(median(layoutCountSamples)),
        nodes: Math.round(median(nodesSamples)),
        heapMB: median(heapSamples),
        appendMs: median(appendSamples),
        checkoutMs: checkoutSamples.length ? median(checkoutSamples) : 0,
        timelineMs: timelineSamples.length ? median(timelineSamples) : 0,
        timelineCells: timelineCellsSamples.length ? Math.round(median(timelineCellsSamples)) : 0,
        scrollMaxFrameMs: scroll.maxFrameMs,
        scrollLongTasks: scroll.longTasks,
      })
    }

    // ── Layer 3a: Heavy Media story (100 turns, 40 inline MediaFrame illustrations) ──
    const mediaTurns = 100
    const mediaCount = 40
    await cdp.evalJson("window.__bench.clear()")
    await gc()
    const mBefore = await cdp.metrics()
    const mOpened = await cdp.evalJson<{
      openMs: number
      sections: number
      frames: number
      canvases: number
      imgs: number
    }>(`window.__bench.openMediaStory(${mediaTurns}, ${mediaCount})`)
    const mAfter = await cdp.metrics()
    const mScroll = await cdp.evalJson<{
      totalMs: number
      maxFrameMs: number
      longTasks: number
      longTaskMaxMs: number
    }>("window.__bench.scrollBurst(12)")
    const media: MediaBenchRow = {
      turns: mediaTurns,
      mediaCount,
      openMs: mOpened.openMs,
      scriptMs: ((mAfter["ScriptDuration"] ?? 0) - (mBefore["ScriptDuration"] ?? 0)) * 1000,
      nodes: Math.round(mAfter["Nodes"] ?? 0),
      frames: mOpened.frames,
      canvases: mOpened.canvases,
      imgs: mOpened.imgs,
      heapMB: (mAfter["JSHeapUsedSize"] ?? 0) / (1024 * 1024),
      scrollMaxFrameMs: mScroll.maxFrameMs,
      scrollLongTasks: mScroll.longTasks,
    }

    // ── Layer 3b: Streaming prose burst (24 frames on top of 200-turn or largest story) ──
    const streamBase = counts.includes(200) ? 200 : counts[counts.length - 1]
    await cdp.evalJson("window.__bench.clear()")
    await cdp.evalJson(`window.__bench.openStory(${streamBase})`)
    const sBefore = await cdp.metrics()
    const streamed = await cdp.evalJson<{ totalMs: number; avgFrameMs: number; maxFrameMs: number; longTasks: number }>(
      "window.__bench.streamBurst(24)",
    )
    const sAfter = await cdp.metrics()
    const stream: StreamBenchRow = {
      baseTurns: streamBase,
      frames: 24,
      avgFrameMs: streamed.avgFrameMs,
      maxFrameMs: streamed.maxFrameMs,
      layoutCount: Math.round((sAfter["LayoutCount"] ?? 0) - (sBefore["LayoutCount"] ?? 0)),
      longTasks: streamed.longTasks,
    }

    return { rows, media, stream }
  } finally {
    cdp?.close()
    browser.kill()
  }
}

// ── Printing ──

const printReport = (report: BenchReport, base?: BenchReport) => {
  console.log(`\n### Layer 1: Pure-JS Micro-Benchmarks (median of ${report.runs} runs)\n`)
  console.log(`| Turns | Total Nodes | Markdown (ms) | versions() (ms) |`)
  console.log(`| ---: | ---: | ---: | ---: |`)
  for (const r of report.micro) {
    const b = base?.micro.find((x) => x.turns === r.turns)
    console.log(
      `| ${r.turns} | ${r.totalNodes} | ${fmt(r.markdownMs, 2)}${deltaStr(r.markdownMs, b?.markdownMs)} | ${fmt(r.versionsMs, 2)}${deltaStr(r.versionsMs, b?.versionsMs)} |`,
    )
  }

  for (const [profile, prof] of Object.entries(report.e2e) as [ProfileName, ProfileReport][]) {
    const baseProf = base?.e2e[profile]
    console.log(`\n### Layer 2: Browser E2E — ${profile} (production build, median of ${report.runs} runs)\n`)
    console.log(
      `| Turns | Open (ms) | Open P95 | Script (ms) | Layout (ms / #) | Append (ms) | Checkout (ms) | Timeline (ms / cells) | DOM Nodes | Heap (MB) | Scroll maxFrame / LT |`,
    )
    console.log(`| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`)
    for (const r of prof.rows) {
      const b = baseProf?.rows.find((x) => x.turns === r.turns)
      console.log(
        `| ${r.turns}` +
          ` | ${fmt(r.openMs)}${deltaStr(r.openMs, b?.openMs)}` +
          ` | ${fmt(r.openP95Ms)}` +
          ` | ${fmt(r.scriptMs)}${deltaStr(r.scriptMs, b?.scriptMs)}` +
          ` | ${fmt(r.layoutMs)} / ${r.layoutCount}` +
          ` | ${fmt(r.appendMs)}${deltaStr(r.appendMs, b?.appendMs)}` +
          ` | ${r.turns >= 25 ? `${fmt(r.checkoutMs)}${deltaStr(r.checkoutMs, b?.checkoutMs)}` : "—"}` +
          ` | ${r.turns >= 25 ? `${fmt(r.timelineMs)}${deltaStr(r.timelineMs, b?.timelineMs)} / ${r.timelineCells}` : "—"}` +
          ` | ${r.nodes}${deltaStr(r.nodes, b?.nodes)}` +
          ` | ${fmt(r.heapMB)}` +
          ` | ${r.turns >= 25 ? `${fmt(r.scrollMaxFrameMs)}ms / ${r.scrollLongTasks}` : "—"} |`,
      )
    }

    const m = prof.media
    const bm = baseProf?.media
    const s = prof.stream
    const bs = baseProf?.stream
    console.log(`\n### Layer 3: Heavy Media & Streaming — ${profile}\n`)
    console.log(
      `| Workload | Open / Avg (ms) | Script / Max (ms) | Frames / Canvases / Imgs | DOM Nodes / Layouts | Heap (MB) | Scroll / Stream LT |`,
    )
    console.log(`| :--- | ---: | ---: | ---: | ---: | ---: | ---: |`)
    console.log(
      `| Media (${m.turns}t / ${m.mediaCount} imgs)` +
        ` | ${fmt(m.openMs)}${deltaStr(m.openMs, bm?.openMs)}` +
        ` | ${fmt(m.scriptMs)}${deltaStr(m.scriptMs, bm?.scriptMs)}` +
        ` | ${m.frames} / ${m.canvases} / ${m.imgs}` +
        ` | ${m.nodes}${deltaStr(m.nodes, bm?.nodes)}` +
        ` | ${fmt(m.heapMB)}` +
        ` | ${fmt(m.scrollMaxFrameMs)}ms / ${m.scrollLongTasks} |`,
    )
    console.log(
      `| Stream (${s.frames}f @ ${s.baseTurns}t)` +
        ` | ${fmt(s.avgFrameMs)}${deltaStr(s.avgFrameMs, bs?.avgFrameMs)}` +
        ` | ${fmt(s.maxFrameMs)}${deltaStr(s.maxFrameMs, bs?.maxFrameMs)}` +
        ` | —` +
        ` | ${s.layoutCount} layouts` +
        ` | —` +
        ` | ${s.longTasks} LT |`,
    )
  }
  console.log("")
}

const makeBenchSvg = (idx: number): string => {
  const hueA = (idx * 37) % 360
  const hueB = (hueA + 55) % 360
  const w = idx % 2 === 0 ? 1280 : 1024
  const h = idx % 2 === 0 ? 720 : 768
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(${hueA},35%,22%)"/><stop offset="100%" stop-color="hsl(${hueB},40%,42%)"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${Math.round(w * 0.65)}" cy="${Math.round(h * 0.35)}" r="${Math.round(h * 0.22)}" fill="hsl(${hueB},60%,70%)" fill-opacity="0.35"/><path d="M0 ${Math.round(h * 0.72)} Q ${Math.round(w * 0.3)} ${Math.round(h * 0.52)} ${Math.round(w * 0.6)} ${Math.round(h * 0.7)} T ${w} ${Math.round(h * 0.62)} L ${w} ${h} L 0 ${h} Z" fill="hsl(${hueA},25%,14%)"/></svg>`
}

// ── Main ──

const report: BenchReport = {
  timestamp: new Date().toISOString(),
  counts,
  runs,
  micro: runMicro(),
  e2e: {},
}

if (!microOnly) {
  const chrome = process.env["CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  if (!existsSync(chrome)) {
    console.error(`Chrome not found at ${chrome}; set CHROME env var or pass --micro-only`)
    process.exit(1)
  }
  const built = await buildProductionHarness()
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url)
      const m = /^\/bench-media\/scene-(\d+)\.svg$/.exec(pathname)
      if (m) {
        return new Response(makeBenchSvg(Number(m[1])), {
          headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
        })
      }
      return new Response(Bun.file(built.html))
    },
  })
  const targetUrl = `http://localhost:${server.port}/`
  try {
    for (const profile of profiles) {
      report.e2e[profile] = await runE2EProfile(chrome, targetUrl, profile)
    }
  } finally {
    void server.stop(true)
    rmSync(built.dir, { recursive: true, force: true })
  }
}

const baseline = comparePath ? (JSON.parse(readFileSync(comparePath, "utf8")) as BenchReport) : undefined
printReport(report, baseline)

if (savePath) {
  mkdirSync(dirname(savePath), { recursive: true })
  writeFileSync(savePath, JSON.stringify(report, null, 2))
  console.log(`Saved benchmark report to ${savePath}`)
}
