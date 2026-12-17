// #347's viewport contract in a real browser (test/ui.ts), clicked as a person clicks: DevTools input lands in the
// sandboxed frames the page itself cannot reach. An inline frame is as tall as its content both ways: a <details>
// opened and closed again returns to its small height, in a fragment (its #__tavern_inline_root__) and in a full
// document whose body is a flex column (kept so); a narrower slot rewraps it and a wider one gives the height back; a
// viewport unit is named once. In the reader, two side docks share their slot by weight, each scrolling its own
// document; a press that folds or unfolds a view keeps the pressed point where it was on screen; and a view's
// tavern.stop() stops the run it named at once, beside the send still waiting, while a stop naming another run does
// nothing.
import type { FrontendDiagnostic } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import { projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import "../src/theme.ts"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { App } from "../src/App.tsx"
import { runReaderControl } from "../src/frontend/snapshot.ts"
import { FrontendSandbox } from "../src/frontend/surfaces.tsx"
import { boot, showCard } from "../src/pages.ts"
import { run as named } from "../src/run-id.ts"
import { composition, log, registry, updateComposition, working } from "../src/store.ts"
import { turn } from "../src/turn.ts"
import { importCard } from "../src/wire.ts"
import { postResult } from "./media-transport.ts"
import { defects, quiet, tracked, until } from "./settle.ts"
import type { InputCommand } from "./ui.ts"
import "../src/app.css"

const rawFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = Object.assign(tracked(rawFetch), { preconnect: rawFetch.preconnect })

const failures: string[] = []
const require = (ok: unknown, label: string) => {
  if (!ok) failures.push(label)
}
const input = (cmd: InputCommand) => rawFetch("/__input", { method: "POST", body: JSON.stringify(cmd) })
/** A real left click `dx`, `dy` into an element of this page (a frame: into its document). */
const clickAt = async (el: Element, dx: number, dy: number) => {
  const r = el.getBoundingClientRect()
  await input({ kind: "click", x: r.left + dx, y: r.top + dy })
}
const frames = (n = 2) =>
  new Promise<void>((resolve) => {
    const step = (left: number) => (left ? requestAnimationFrame(() => step(left - 1)) : resolve())
    step(n)
  })
/** A frame's height once it holds still for a few frames (fonts and the first layout settle after its ready). */
const steady = async (height: () => number) => {
  let last = -1
  while (height() !== last) {
    last = height()
    await frames(6)
  }
  return last
}
const model = (body: unknown) => rawFetch("/__fixture/model", { method: "POST", body: JSON.stringify(body) })

const snapshotOf = (view: ViewSpec) =>
  projectFrontendSnapshot({
    view,
    latest: true,
    interactive: true,
    status: { phase: "idle", busy: false, streaming: false, runId: null },
    state: {},
    turn: { id: 0, number: 0, prose: "" },
  })

/** One view in a slot `width` wide, outside the reader: its measures, fills and diagnostics. */
const mount = (view: ViewSpec, width: number) => {
  const host = document.createElement("div")
  // in the viewport: Chrome does not render a cross-origin frame out of it (no layout, no observers, no clicks)
  host.style.cssText = `position: fixed; inset: 0 auto auto 0; width: ${width}px; z-index: 1`
  document.body.append(host)
  const sizes: { height: number; width: number }[] = []
  const fills: string[] = []
  const diagnostics: FrontendDiagnostic[] = []
  const dispose = render(
    () => (
      <FrontendSandbox
        view={view}
        snapshot={snapshotOf(view)}
        onMeasure={(height, measuredAt) => sizes.push({ height, width: measuredAt })}
        onFill={(p) => {
          if (p.text) fills.push(p.text)
        }}
        onDiagnostic={(d) => diagnostics.push(d)}
      />
    ),
    host,
  )
  const sandbox = host.querySelector<HTMLElement>(".frontend-sandbox")!
  return {
    host,
    frame: host.querySelector("iframe")!,
    sizes,
    fills,
    diagnostics,
    height: () => Number.parseInt(sandbox.style.height || "0", 10),
    close: () => {
      dispose()
      host.remove()
    },
  }
}

const LINE = "潮水退去，渡口的石阶一级一级露出来，老艄公把缆绳又绕了一圈。"
const FOLD_FRAGMENT: ViewSpec = {
  id: ProductId.make("fold"),
  html: `<details id="fold"><summary style="display:block;height:24px">心声</summary><div style="height:400px"></div></details><p style="margin:12px 0;font:16px/20px sans-serif">${LINE.repeat(4)}</p>`,
  script: `new ResizeObserver(() => tavern.fill("GUTTER:" + (innerWidth - document.documentElement.clientWidth))).observe(document.documentElement)`,
}
const FOLD_DOCUMENT: ViewSpec = {
  id: ProductId.make("whole"),
  html: `<!doctype html><html><head><style>body{display:flex;flex-direction:column;gap:6px;margin:8px}summary{display:block;height:24px}</style></head><body><details><summary>展开</summary><div style="height:300px"></div></details><div style="height:20px"></div></body></html>`,
  script: `tavern.fill("BODY:" + getComputedStyle(document.body).display)`,
}
const VIEWPORT_UNIT: ViewSpec = {
  id: ProductId.make("tall"),
  html: '<div class="full">满屏</div>',
  css: ".full { min-height: 100vh }",
}

const probe = (id: string, key: string) => `
      tavern.on("composer:change", (c) => {
        if (c.text !== "PROBE_${key}") return
        scrollTo(0, 120)
        tavern.fill("${key}:" + JSON.stringify({ tall: document.scrollingElement!.scrollHeight > innerHeight + 100, y: scrollY }))
      })`
const CARD = `id: viewport_contract
title: 视窗契约卡
summary: 验证内联视窗两向贴合、多 Dock 按权分槽、按压锚定与旁路急停。
version: "1.0"
source: hand
fiction:
  - id: base
    text: 渡口。
greetings:
  - text: |-
${Array.from({ length: 12 }, () => `      ${LINE.repeat(3)}`).join("\n\n")}
lore: []
guard: []
views:
  - id: tide
    label: 潮汐
    surface: dock
    dock: side
    html: '<div style="height:2000px">潮汐</div>'
    script: |${probe("tide", "TIDE")}
  - id: chart
    label: 海图
    surface: dock
    dock: side
    weight: 3
    html: '<div style="height:2000px">海图</div>'
    script: |${probe("chart", "CHART")}
  - id: fold
    label: 心声
    html: '<details id="fold" open><summary style="display:block;height:30px">心声</summary><div style="height:300px"></div></details>'
    script: |
      let armed = false
      let stopped = false
      tavern.on("status:change", (s) => {
        if (!armed || stopped || !s.streaming || !s.runId) return
        stopped = true
        tavern.stop()
        tavern.fill("STOP:" + s.runId)
      })
      tavern.on("composer:change", (c) => {
        if (c.text !== "SEND_AND_STOP" || armed) return
        armed = true
        tavern.send("走吧。").then(
          () => tavern.fill("SENT:ok"),
          (e) => tavern.fill("SENT:" + String(e && e.message)),
        )
      })
`

const pressBegin = async () => {
  const key = () => document.querySelector<HTMLButtonElement>(".manifest button.begin:not(:disabled)")
  require(await until(key), "the card's page offers Begin")
  key()?.click()
}

const run = async () => {
  const bridge = installDiagnosticsBridge()
  bridge.begin()

  // 1. A fragment: a real click opens the fold and another closes it, the frame back at its small height; no
  //    scrollbar ever narrows it. A narrower slot rewraps the paragraph taller; the width back, the height back.
  {
    const v = mount(FOLD_FRAGMENT, 360)
    require(await until(() => v.height() > 0 && v.sizes.length > 0), "the fragment measures itself")
    const closed = await steady(v.height)
    require(closed > 60 && closed < 300, `a closed fold is small (${closed}px)`)
    await clickAt(v.frame, 20, 12)
    require(await until(() => v.height() >= closed + 390), `a click opens the fold (${closed} → ${v.height()})`)
    await clickAt(v.frame, 20, 12)
    require(await until(() => v.height() === closed), `a second click closes it, back to ${closed}px (${v.height()})`)
    require(v.fills.length > 0 &&
      v.fills.every((f) => f === "GUTTER:0"), `no scrollbar narrows the frame (${JSON.stringify(v.fills)})`)
    v.host.style.width = "180px"
    require(await until(() => v.height() > closed), `a narrower slot rewraps taller (${v.height()})`)
    require(v.sizes.at(-1)?.width === 180, `measured at its new width (${JSON.stringify(v.sizes.at(-1))})`)
    v.host.style.width = "360px"
    require(await until(() => v.height() === closed), `the width back, the height back (${v.height()} vs ${closed})`)
    require(!v.diagnostics.some(
      (d) => d.kind === "contract-warn" && d.code === "inline-viewport-unit",
    ), "no viewport unit, no word of one")
    v.close()
  }

  // 2. A full document whose body is a flex column with margins: kept so, measured margins and all, and the fold's
  //    open and close come back to the same height.
  {
    const v = mount(FOLD_DOCUMENT, 360)
    require(await until(() => v.height() > 0), "the full document measures itself")
    const closed = await steady(v.height)
    require(Math.abs(closed - 66) <= 1, `margins, gap and boxes measured whole: 8+24+6+20+8 (${closed})`)
    require(await until(() => v.fills.includes("BODY:flex")), `the body keeps its display (${JSON.stringify(v.fills)})`)
    await clickAt(v.frame, 20, 8 + 12)
    require(await until(() => v.height() >= closed + 290), `a click opens the fold (${v.height()})`)
    await clickAt(v.frame, 20, 8 + 12)
    require(await until(() => v.height() === closed), `a second click closes it, back to ${closed}px (${v.height()})`)
    v.close()
  }

  // 3. A viewport unit in an inline view is named, once.
  {
    const v = mount(VIEWPORT_UNIT, 360)
    const named = () => v.diagnostics.filter((d) => d.kind === "contract-warn" && d.code === "inline-viewport-unit")
    require(await until(() => named().length > 0), "a viewport unit is named")
    await frames(20)
    require(named().length === 1, `once (${named().length})`)
    v.close()
  }

  await boot()
  render(() => <App />, document.getElementById("root")!)
  await quiet()
  const card = await importCard(CARD)
  await showCard(card.id)
  await quiet()
  await pressBegin()
  const fold = () => document.querySelector<HTMLElement>('.frontend-latest-slot .frontend-sandbox[data-view-id="fold"]')
  const foldHeight = () => Number.parseInt(fold()?.style.height || "0", 10)
  require(await until(
    () => registry.get(log).nodes.size === 1 && foldHeight() >= 300,
  ), `the story opens with its docks and its open fold (${foldHeight()})`)

  // 4. Two docks in the side slot: one column, shared 1 : 3, each scrolling its own document.
  {
    const docks = document.querySelectorAll('.frontend-dock[data-dock="side"]')
    require(docks.length === 1, `one side slot (${docks.length})`)
    const [tide, chart] = [...(docks[0]?.querySelectorAll<HTMLElement>(":scope > .frontend-sandbox") ?? [])]
    const t = tide?.getBoundingClientRect()
    const c = chart?.getBoundingClientRect()
    require(t &&
      c &&
      Math.abs(c.height - 3 * t.height) <= 3 &&
      t.width === c.width &&
      c.top >= t.bottom - 1, `stacked and shared by weight 1 : 3 (${t?.height} : ${c?.height})`)
    for (const key of ["TIDE", "CHART"]) {
      updateComposition({ text: `PROBE_${key}` })
      require(await until(() =>
        registry.get(composition).text.startsWith(`${key}:`),
      ), `the ${key} dock answers (${registry.get(composition).text})`)
      const got = registry.get(composition).text
      if (got.startsWith(`${key}:`)) {
        const { tall, y } = JSON.parse(got.slice(key.length + 1)) as { tall: boolean; y: number }
        require(tall && y === 120, `the ${key} dock scrolls its own document (${got})`)
      }
    }
    updateComposition({ text: "" })
  }

  // 5. A press that closes the fold, then opens it again: the pressed summary stays where it was on screen, though the
  //    column was at its end (the close would clamp it down) and following (the open would pull it up).
  {
    const scroller = document.querySelector<HTMLElement>(".scroll")!
    await quiet()
    await frames(4)
    require(scroller.scrollTop > 0, `the column is scrolled to its end before the press (${scroller.scrollTop})`)
    const before = fold()!.getBoundingClientRect().top
    await clickAt(fold()!, 20, 15)
    require(await until(() => foldHeight() > 0 && foldHeight() < 100), `the press closes the fold (${foldHeight()})`)
    await frames(3)
    const closedAt = fold()!.getBoundingClientRect().top
    require(Math.abs(closedAt - before) <= 2, `closed, the summary holds its place (${before} → ${closedAt})`)
    await clickAt(fold()!, 20, 15)
    require(await until(() => foldHeight() >= 300), `the press opens it again (${foldHeight()})`)
    await frames(3)
    const openAt = fold()!.getBoundingClientRect().top
    require(Math.abs(openAt - before) <= 2, `opened, the summary holds its place (${before} → ${openAt})`)
  }

  // 6. tavern.stop() while the view's own send waits on the run: the stop does not queue behind it.
  const seen: string[] = []
  const unseen = registry.subscribe(composition, (c) => seen.push(c.text))
  let stoppedRun: string | undefined
  {
    const long = "江风一阵紧过一阵，".repeat(40)
    await model({ clear: true, turns: [{ prose: long, narrateDelay: 150 }] })
    const nodes = registry.get(log).nodes.size
    const started = performance.now()
    updateComposition({ text: "SEND_AND_STOP" })
    require(await until(
      () => seen.some((s) => s.startsWith("STOP:")),
      5000,
    ), `the view stops its run (${JSON.stringify(seen)})`)
    stoppedRun = seen.find((s) => s.startsWith("STOP:"))?.slice(5)
    require(await until(
      () => !registry.get(working) && seen.some((s) => s.startsWith("SENT:")),
      5000,
    ), `the run ends and the send answers long before the prose would (${JSON.stringify(seen)})`)
    require(performance.now() - started < 5000, "stopped in time")
    const head = registry.get(log).head
    const prose = head === null ? undefined : registry.get(log).nodes.get(head)?.prose
    require(registry.get(log).nodes.size === nodes ||
      prose !==
        long, `withdrawn, or halted short of the whole prose (${registry.get(log).nodes.size}, ${prose?.length})`)
  }

  // 7. A stop naming another run (the one before, a stale one) leaves this run to finish.
  {
    const prose = "雾里的灯一盏盏亮起来。".repeat(4)
    await model({ clear: true, turns: [{ prose, narrateDelay: 120 }] })
    updateComposition({ text: "再走一程。" })
    turn.act()
    require(await until(() => registry.get(named) !== null && registry.get(named) !== stoppedRun), "a new run is named")
    runReaderControl({ action: "stop", runId: stoppedRun ?? "0" })
    runReaderControl({ action: "stop", runId: "a run of another page" })
    require(await until(() => !registry.get(working), 10_000), "the run finishes")
    const head = registry.get(log).head
    const landed = head === null ? undefined : registry.get(log).nodes.get(head)?.prose
    require(landed === prose, `its prose lands whole (${landed})`)
  }
  unseen()

  const diagnostics = defects(bridge.end().diagnostics)
  require(diagnostics.length === 0, `Solid diagnostics clean: ${JSON.stringify(diagnostics)}`)
}

void run()
  .catch((e: Error) => {
    failures.push(e.stack ?? e.message)
  })
  .then(() => postResult({ failures }))
