// #348's viewport contract in a real browser (test/ui.ts), clicked as a person clicks: DevTools input lands in the
// sandboxed frames the page itself cannot reach. A view's box is what its frame declares and nothing the guest does
// moves it: a fold opened in a fixed box scrolls inside the guest's own document, and its summary takes a tap even where
// the box is clipped; an aspect box follows its column's width. In the reader, two side docks share the column by
// weight and two bottom docks the band, each scrolling its own document, the slot as large as its largest frame; the
// reader's keys sit beside the column. A historical view's slot is its declared box before, while and after its frame
// mounts. And a view's tavern.stop() stops the run it named at once, beside the send still waiting, while a stop naming
// another run does nothing. Under 72rem the side column is a drawer the strip's key opens, its frames never reloaded. A
// stream view is the flow, one document across turns, its own swipe and checkout, the drawer and both widths.
import { projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import "../src/theme.ts"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { App } from "../src/App.tsx"
import { runReaderControl } from "../src/frontend/snapshot.ts"
import { FrontendSandbox } from "../src/frontend/surfaces.tsx"
import { boot, close, open, showCard } from "../src/pages.ts"
import { run as named } from "../src/run-id.ts"
import { composition, updateComposition } from "../src/composition.ts"
import { log, working } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { turn } from "../src/turn.ts"
import { wide } from "../src/viewport.ts"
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
const model = (body: unknown) => rawFetch("/__fixture/model", { method: "POST", body: JSON.stringify(body) })
const near = (a: number | undefined, b: number, by = 1) => a !== undefined && Math.abs(a - b) <= by

const snapshotOf = (view: ViewSpec) =>
  projectFrontendSnapshot({
    view,
    latest: true,
    interactive: true,
    status: { phase: "idle", busy: false, streaming: false, runId: null },
    revision: "r.0",
    state: {},
    turn: null,
  })

/** One view in a slot `width` wide (clipped to `clip` px tall when given), outside the reader: its box and fills. */
const mount = (view: ViewSpec, width: number, clip?: number) => {
  const host = document.createElement("div")
  // in the viewport: Chrome does not render a cross-origin frame out of it (no layout, no clicks)
  host.style.cssText = `position: fixed; inset: 0 auto auto 0; width: ${width}px; z-index: 1${
    clip === undefined ? "" : `; height: ${clip}px; overflow: hidden`
  }`
  document.body.append(host)
  const fills: string[] = []
  const dispose = render(
    () => (
      <FrontendSandbox
        view={view}
        snapshot={snapshotOf(view)}
        onFill={(p) => {
          if (p.text) fills.push(p.text)
        }}
      />
    ),
    host,
  )
  const sandbox = host.querySelector<HTMLElement>(".frontend-sandbox")!
  const frame = host.querySelector("iframe")!
  return {
    host,
    frame,
    fills,
    box: () => sandbox.getBoundingClientRect(),
    frameBox: () => frame.getBoundingClientRect(),
    close: () => {
      dispose()
      host.remove()
    },
  }
}

const LINE = "潮水退去，渡口的石阶一级一级露出来，老艄公把缆绳又绕了一圈。"
const FOLD: ViewSpec = {
  id: ProductId.make("fold"),
  frame: { height: 120 },
  html: `<details id="fold"><summary style="display:block;height:24px">心声</summary><div style="height:400px"></div></details>`,
  script: `const fold = document.getElementById("fold") as HTMLDetailsElement
tavern.fill("FOLD:ready")
fold.addEventListener("toggle", () => {
  const root = document.scrollingElement!
  tavern.fill("FOLD:" + JSON.stringify({ open: fold.open, scrolls: root.scrollHeight > innerHeight, inner: innerHeight }))
})`,
}
const PICTURE: ViewSpec = { id: ProductId.make("picture"), frame: { aspect: "16 / 9" }, html: "<div>画</div>" }

const probe = (key: string) => `
      const born = Math.random()
      tavern.on("composer:change", (c) => {
        if (c.text !== "PROBE_${key}") return
        scrollTo(0, 120)
        tavern.fill("${key}:" + JSON.stringify({ tall: document.scrollingElement!.scrollHeight > innerHeight + 100, y: scrollY, born }))
      })`
const CARD = `id: viewport_contract
title: 视窗契约卡
summary: 验证声明画幅、多 Dock 按权分槽、历史槽位零跳动与旁路急停。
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
    script: |${probe("TIDE")}
  - id: chart
    label: 海图
    surface: dock
    dock: side
    frame: { width: 360, weight: 3 }
    html: '<div style="height:2000px">海图</div>'
    script: |${probe("CHART")}
  - id: log
    label: 航海日志
    surface: dock
    dock: bottom
    frame: { height: 120 }
    html: '<div style="width:2000px;height:400px">日志</div>'
  - id: knots
    label: 航速
    surface: dock
    dock: bottom
    frame: { height: 150, weight: 2 }
    html: '<div style="width:2000px;height:400px">航速</div>'
  - id: echo
    label: 回声
    residency: past
    frame: { height: 200 }
    html: '<div style="height:600px">回声</div>'
  - id: fold
    label: 心声
    frame: { height: 120 }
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
        tavern.advance({ input: "走吧。" }).then(
          () => tavern.fill("SENT:ok"),
          (e) => tavern.fill("SENT:" + String(e && e.message)),
        )
      })
`

/** A stream with everything the native flow would draw beside it: a latest and a past view, and a side dock. */
const STREAM_CARD = `id: stream_contract
title: 江流卡
summary: 验证流视图取代阅读流、跨轮跨分支常驻。
version: "1.0"
source: hand
fiction:
  - id: base
    text: 渡口。
greetings:
  - text: 江面起了雾。
lore: []
guard: []
theaters:
  - id: options
    label: 接下来
    surface: composer
    text: 两条建议。
    schema: { type: array, items: { type: string }, maxItems: 3 }
views:
  - id: flow
    label: 江流
    surface: stream
    html: '<div id="flow"></div>'
    script: |
      const born = Math.random()
      const reasons: string[] = []
      tavern.on("snapshot", (ev) => { reasons.push(ev.reason) })
      const answer = (key: string, p: Promise<{ turn: { id: number } | null }>) =>
        p.then(
          (s) => tavern.fill(key + ":" + JSON.stringify({ born, turn: s.turn?.id ?? null, reasons })),
          (e) => tavern.fill(key + ":" + JSON.stringify({ born, error: String(e) })),
        )
      tavern.on("composer:change", (c) => {
        if (c.text === "PROBE_STREAM") answer("STREAM", Promise.resolve(tavern.current))
        if (c.text === "STREAM_SWIPE") answer("SWIPED", tavern.swipe())
        if (c.text.startsWith("STREAM_CHECKOUT:")) answer("CHECKED", tavern.checkout(Number(c.text.slice(16))))
      })
  - id: hud
    label: 状态
    residency: latest
    html: '<div>hud</div>'
  - id: echo
    residency: past
    html: '<div>echo</div>'
  - id: tide
    label: 潮汐
    surface: dock
    dock: side
    html: '<div>潮汐</div>'
`

/** What a side dock's own script says when asked: its scroll, and the number it drew as its document loaded. */
const probeDock = async (key: string) => {
  updateComposition({ text: "" })
  await until(() => registry.get(composition).text === "")
  updateComposition({ text: `PROBE_${key}` })
  const answered = await until(() => registry.get(composition).text.startsWith(`${key}:`))
  const got = registry.get(composition).text
  if (!answered) failures.push(`${key} timed out with ${JSON.stringify(got)}`)
  updateComposition({ text: "" })
  return answered ? (JSON.parse(got.slice(key.length + 1)) as { tall: boolean; y: number; born: number }) : undefined
}

const pressBegin = async () => {
  const key = () => document.querySelector<HTMLButtonElement>(".manifest button.begin:not(:disabled)")
  require(await until(key), "the card's page offers Begin")
  key()?.click()
}

const run = async () => {
  const bridge = installDiagnosticsBridge()
  bridge.begin()

  // 1. A fold in a fixed box, the box clipped short of its end: a real tap on the summary opens it and another closes
  //    it; open, the guest's own document scrolls, and the box never moves.
  {
    const v = mount(FOLD, 360, 60)
    require(await until(() => v.fills.includes("FOLD:ready")), "the fold's document is up")
    require(near(v.box().height, 120) && near(v.frameBox().height, 120), `120px as declared (${v.box().height})`)
    await frames(6)
    await clickAt(v.frame, 20, 12)
    require(await until(() =>
      v.fills.some((f) => f.startsWith('FOLD:{"open":true')),
    ), `a tap opens it (${JSON.stringify(v.fills)})`)
    const opened = v.fills.find((f) => f.startsWith('FOLD:{"open":true'))
    require(opened?.includes('"scrolls":true') &&
      opened.includes('"inner":120'), `open, it scrolls inside its box (${opened})`)
    require(near(v.box().height, 120), `the box does not grow (${v.box().height})`)
    await clickAt(v.frame, 20, 12)
    require(await until(() =>
      v.fills.some((f) => f.startsWith('FOLD:{"open":false')),
    ), `a second tap closes it (${JSON.stringify(v.fills)})`)
    require(near(v.box().height, 120), `nor shrink (${v.box().height})`)
    v.close()
  }

  // 2. An aspect box is its column's width over its aspect, at every width: CSS, nothing measured.
  {
    const v = mount(PICTURE, 360)
    require(await until(() => near(v.box().height, 202.5)), `16 / 9 of 360px (${v.box().height})`)
    v.host.style.width = "180px"
    await frames(2)
    require(near(v.box().height, 101.25) && near(v.frameBox().height, 101.25), `and of 180px (${v.box().height})`)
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
  require(await until(
    () => registry.get(log).nodes.size === 1 && Boolean(fold()),
  ), "the story opens with its docks and its fold")
  require(near(
    fold()?.getBoundingClientRect().height,
    120,
  ), `the fold is its declared 120px, open or not (${fold()?.getBoundingClientRect().height})`)

  // 3. Two docks in the side column, as wide as the wider frame and shared 1 : 3; two in the bottom band, as tall as
  //    the taller and shared 1 : 2; nothing overflows its slot, each scrolls its own document; the keys sit beside.
  {
    const side = document.querySelector<HTMLElement>('.frontend-dock[data-dock="side"]')
    const s = side?.getBoundingClientRect()
    require(near(s?.width, 360), `the side column is its widest frame, 360px (${s?.width})`)
    const [tide, chart] = [...(side?.querySelectorAll<HTMLElement>(":scope > .frontend-sandbox") ?? [])]
    const t = tide?.getBoundingClientRect()
    const c = chart?.getBoundingClientRect()
    require(t &&
      c &&
      s &&
      near(c.height, 3 * t.height, 3) &&
      near(t.height + c.height, s.height, 1) &&
      t.width === s.width &&
      c.top >=
        t.bottom -
          1, `stacked and shared by weight 1 : 3 within the column (${t?.height} : ${c?.height} of ${s?.height})`)
    const band = document.querySelector<HTMLElement>('.frontend-dock[data-dock="bottom"]')
    const b = band?.getBoundingClientRect()
    require(near(b?.height, 150), `the bottom band is its tallest frame, 150px (${b?.height})`)
    const [log0, knots] = [...(band?.querySelectorAll<HTMLElement>(":scope > .frontend-sandbox") ?? [])]
    const l = log0?.getBoundingClientRect()
    const k = knots?.getBoundingClientRect()
    require(l &&
      k &&
      b &&
      near(k.width, 2 * l.width, 3) &&
      near(l.width + k.width, b.width, 1) &&
      l.height === b.height &&
      k.height ===
        b.height, `side by side and shared by weight 1 : 2 within the band (${l?.width} : ${k?.width} of ${b?.width})`)
    require(band &&
      band.scrollWidth <= band.clientWidth &&
      side &&
      side.scrollHeight <= side.clientHeight, "no slot overflows")
    const keys = document.querySelector(".stage-keys")?.getBoundingClientRect()
    require(!keys ||
      (s && keys.right <= s.left), `the reader's keys sit beside the column (${keys?.right} vs ${s?.left})`)
    for (const key of ["TIDE", "CHART"]) {
      const got = await probeDock(key)
      require(got?.tall && got.y === 120, `the ${key} dock scrolls its own document (${JSON.stringify(got)})`)
    }
  }

  // 4. tavern.stop() while the view's own send waits on the run: the stop does not queue behind it.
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

  // 5. A stop naming another run (the one before, a stale one) leaves this run to finish.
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
  // 6. A long turn puts the opening's past view far above: its slot holds the declared 200px with no frame in it, and
  //    the same 200px while its frame mounts and after; nothing below it moves as it does.
  {
    const prose = Array.from({ length: 40 }, () => LINE.repeat(3)).join("\n\n")
    await model({ clear: true, turns: [{ prose }] })
    const before = registry.get(log).nodes.size
    updateComposition({ text: "远行。" })
    turn.act()
    require(await until(
      () => !registry.get(working) && registry.get(log).nodes.size > before,
      10_000,
    ), "the long turn lands")
    await quiet()
    const slot = () =>
      document.querySelector<HTMLElement>('main > section:first-of-type .frontend-node-slot[data-view-id="echo"]')
    const after = () => slot()?.parentElement?.nextElementSibling ?? slot()?.closest("section")?.nextElementSibling
    require(await until(
      () => Boolean(slot()) && !slot()!.querySelector("iframe"),
    ), "far off screen, the past slot holds no frame")
    const unmounted = slot()?.getBoundingClientRect().height
    require(near(unmounted, 200), `unmounted, it is its declared box (${unmounted})`)
    // Give the reader the same signal to release auto-follow as a player scrolling back through the story.
    document.querySelector(".scroll")?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }))
    slot()?.scrollIntoView({ block: "center", behavior: "instant" })
    const gapBefore = () => (after()?.getBoundingClientRect().top ?? 0) - (slot()?.getBoundingClientRect().top ?? 0)
    const gap0 = gapBefore()
    require(await until(() => Boolean(slot()?.querySelector("iframe"))), "in view, its frame mounts")
    await frames(4)
    const mounted = slot()?.getBoundingClientRect().height
    const sandbox = slot()?.querySelector(".frontend-sandbox")?.getBoundingClientRect().height
    require(near(mounted, 200) && near(sandbox, 200), `mounted, the same box (${mounted}, frame's ${sandbox})`)
    require(near(gapBefore(), gap0), `nothing below it moves (${gap0} → ${gapBefore()})`)
    document.querySelector(".scroll")?.scrollTo({ top: 1e9, behavior: "instant" })
    require(await until(() => !slot()?.querySelector("iframe")), "scrolled away, its frame goes")
    require(near(slot()?.getBoundingClientRect().height, 200), "and its box stays")
  }

  // 7. Under 72rem the side column is a drawer over the reader: the same frames, never reloaded, closed and inert until
  //    the strip's key opens it, the focus moving into it; Escape, a press on its scrim and the key close it, the focus
  //    back on the key; a page laid over the reader closes it. Turned wide while open, it is the column again and keeps
  //    the focus.
  {
    const side = () => document.querySelector<HTMLElement>('.frontend-dock[data-dock="side"]')
    const tide = () => side()?.querySelector<HTMLIFrameElement>('.frontend-sandbox[data-view-id="tide"] iframe')
    const key = () => document.querySelector<HTMLElement>('.strip-end [aria-controls="side-dock"]')
    const panel = () => side()?.parentElement?.getBoundingClientRect()
    const frame = tide()
    frame?.addEventListener("load", () => failures.push("the existing tide iframe loaded another document"))
    const born = (await probeDock("TIDE"))?.born
    require(born !== undefined, "the tide dock tells its number")
    require(!key(), "a wide screen has no drawer key")
    const fades = ["::before", "::after"].map((p) => Number(getComputedStyle(side()!.parentElement!, p).zIndex))
    require(fades.every(
      (z) => Number(getComputedStyle(side()!).zIndex) > z,
    ), `the column stacks above the reader's edge fades, which never paint over a view (${fades.join(", ")})`)

    await input({ kind: "size", width: 800, height: 800 })
    require(await until(() => !wide() && Boolean(key())), "narrow, the strip offers the drawer's key")
    const closed = () => side()?.dataset.drawer === "closed" && side()?.inert === true
    require(await until(closed), `closed by default and inert (${side()?.dataset.drawer})`)
    require(await until(
      () => (side()?.getBoundingClientRect().left ?? 0) >= (panel()?.right ?? 0) - 1,
    ), "slid out past the panel's edge")
    require(tide() === frame, "the same frame, not moved")
    require((await probeDock("TIDE"))?.born === born, "closed, it still hears the reader, and was never reloaded")
    require(key()?.getAttribute("aria-expanded") === "false", "the key says it is closed")

    const openIt = async (label: string) => {
      const k = key()!.getBoundingClientRect()
      await input({ kind: "click", x: k.left + k.width / 2, y: k.top + k.height / 2 })
      require(await until(
        () => side()?.dataset.drawer === "open" && side()?.inert === false,
      ), `${label}: the key opens it`)
      require(await until(() => {
        const s = side()?.getBoundingClientRect()
        const p = panel()
        return s && p && s.right <= p.right + 1 && s.left >= p.left
      }), `${label}: open, it lies within the panel`)
      require(key()?.getAttribute("aria-expanded") === "true", `${label}: the key says it is open`)
      require(document.activeElement ===
        side(), `${label}: the focus is in the panel (${document.activeElement?.tagName})`)
    }
    const backOnKey = async (label: string) =>
      require(await until(() => document.activeElement === key()), `${label}: the focus is back on the key`)
    await openIt("first")
    await input({ kind: "key", key: "Escape" })
    require(await until(closed), "Escape closes it")
    await backOnKey("Escape")
    await openIt("second")
    const p = panel()!
    await input({ kind: "click", x: p.left + 12, y: p.top + p.height / 2 })
    require(await until(closed), "a press on the scrim closes it")
    await backOnKey("the scrim")
    await openIt("third")
    const k = key()!.getBoundingClientRect()
    await input({ kind: "click", x: k.left + k.width / 2, y: k.top + k.height / 2 })
    require(await until(closed), "the key closes it")
    await backOnKey("the key")

    // a page laid over the reader closes an open drawer, and nothing in the reader's panel stacks above that page
    await openIt("covered")
    open("workshop")
    const cover = () => document.querySelector<HTMLElement>(".status-page")
    require(await until(() => Boolean(cover())), "the workshop covers the reader")
    require(await until(closed), "a page over the reader closes the drawer")
    const shell = side()!.closest<HTMLElement>(".panel")!
    require(getComputedStyle(shell).isolation === "isolate", "the reader's panel is a stacking context of its own")
    const edge = shell.getBoundingClientRect()
    const atop = document.elementFromPoint(edge.right - 24, edge.top + edge.height / 2)
    require(Boolean(atop?.closest(".status-page")), `the page lies above where the drawer was (${atop?.className})`)
    require(await until(() => history.state?.back === 1), "the workshop has its back entry")
    close()
    require(await until(() => !history.state?.back), "back at the reader history entry")
    require(await until(() => !cover() && Boolean(key())), "back on the reader")
    require(closed(), "and the drawer is still closed")

    await openIt("fourth")
    await input({ kind: "size", width: 1280, height: 800 })
    require(await until(() => wide() && side()?.dataset.drawer === undefined), "wide again, no drawer")
    require(near(side()?.getBoundingClientRect().width, 360) && !side()?.inert, "the column beside the reader again")
    require(await until(() => document.activeElement === side()), "turned wide while open, the column keeps the focus")
    require(tide() === frame, "the same frame across both crossings")
    const after = await probeDock("TIDE")
    if (after) require(after.born === born, "the dock document never reloaded")
  }

  // 8. A stream view is the flow: one document in its place, mounted once and kept across a turn as it streams and
  //    lands, the view's own swipe and checkout, and the drawer at both widths. The native flow is gone whole (its turns,
  //    the follow machine and its key, the tail and past slots, a draft); the composer, its options, the keys and the
  //    side dock stay.
  {
    const stream = await importCard(STREAM_CARD)
    await showCard(stream.id)
    await quiet()
    const streamFrames = new Set<Element>()
    const mounts = new MutationObserver(() => {
      for (const el of document.querySelectorAll(".frontend-stream iframe")) streamFrames.add(el)
    })
    mounts.observe(document.getElementById("root")!, { childList: true, subtree: true })
    await pressBegin()
    const flowFrame = () => document.querySelector<HTMLIFrameElement>('.frontend-stream [data-view-id="flow"] iframe')
    require(await until(() => registry.get(log).nodes.size === 1 && Boolean(flowFrame())), "the stream takes the flow")
    const frame = flowFrame()
    const native = () =>
      [".scroll", "main > section", ".latest", ".frontend-latest-slot", ".frontend-node-slot", "section.draft"].filter(
        (q) => document.querySelector(q),
      )
    require(native().length === 0, `no native flow beside it (${native().join(", ")})`)
    require(Boolean(document.querySelector(".reader-body > .composer")), "the composer stays")
    require(Boolean(document.querySelector('.frontend-dock[data-dock="side"] iframe')), "the side dock stays")
    const asked = async (marker: string, key: string) => {
      updateComposition({ text: "" })
      await until(() => registry.get(composition).text === "")
      updateComposition({ text: marker })
      const ok = await until(() => registry.get(composition).text.startsWith(`${key}:`), 5000)
      const got = registry.get(composition).text
      if (!ok) failures.push(`${key} timed out with ${JSON.stringify(got)}`)
      updateComposition({ text: "" })
      return ok
        ? (JSON.parse(got.slice(key.length + 1)) as { born: number; turn: number | null; reasons: string[] })
        : undefined
    }
    const born = (await asked("PROBE_STREAM", "STREAM"))?.born
    require(born !== undefined, "the stream tells its number")

    await model({
      clear: true,
      turns: [{ prose: "雾散了。".repeat(30), narrateDelay: 60, canned: { options: ["上船", "回岸"] } }],
    })
    updateComposition({ text: "看看江面。" })
    turn.act()
    require(await until(() => registry.get(working)), "a turn runs")
    require(native().length === 0 &&
      flowFrame() === frame, `streaming, still no native flow and the same frame (${native().join(", ")})`)
    require(await until(() => !registry.get(working) && registry.get(log).nodes.size === 2, 10_000), "the turn lands")
    await quiet()
    const first = registry.get(log).head
    require(native().length === 0 && flowFrame() === frame, "landed, the same")
    require(await until(
      () => document.querySelectorAll(".stream-foot .option").length === 2,
    ), "the head's options stand above the composer")

    const swiped = await asked("STREAM_SWIPE", "SWIPED")
    require(swiped &&
      swiped.born === born &&
      swiped.turn !== first, `the view's swipe answers in the same document (${JSON.stringify(swiped)})`)
    require(await until(() => !registry.get(working) && registry.get(log).head !== first), "the swipe lands")
    const checked = await asked(`STREAM_CHECKOUT:${first}`, "CHECKED")
    require(checked &&
      checked.born === born &&
      checked.turn === first &&
      checked.reasons.includes(
        "checkout",
      ), `the view's checkout lands in it as a checkout (${JSON.stringify(checked)})`)
    require(await until(() => registry.get(log).head === first), "the head moved back")

    const key = () => document.querySelector<HTMLElement>('.strip-end [aria-controls="side-dock"]')
    await input({ kind: "size", width: 800, height: 800 })
    require(await until(() => !wide() && Boolean(key())), "narrow, with the drawer's key")
    const k = key()!.getBoundingClientRect()
    await input({ kind: "click", x: k.left + k.width / 2, y: k.top + k.height / 2 })
    require(await until(
      () => document.querySelector<HTMLElement>(".frontend-dock")?.dataset.drawer === "open",
    ), "the drawer opens")
    await input({ kind: "key", key: "Escape" })
    require(await until(
      () => document.querySelector<HTMLElement>(".frontend-dock")?.dataset.drawer === "closed",
    ), "and closes")
    await input({ kind: "size", width: 1280, height: 800 })
    require(await until(() => wide()), "wide again")
    await frames(4)
    mounts.disconnect()
    require(flowFrame() === frame && streamFrames.size === 1, `one stream frame all along (${streamFrames.size})`)
    const after = await asked("PROBE_STREAM", "STREAM")
    if (after) require(after.born === born, "the stream document never reloaded")
    require(native().length === 0, "and no native flow came back")
  }

  const diagnostics = defects(bridge.end().diagnostics)
  require(diagnostics.length === 0, `Solid diagnostics clean: ${JSON.stringify(diagnostics)}`)
}

void run()
  .catch((e: Error) => {
    failures.push(e.stack ?? e.message)
  })
  .then(() => postResult({ failures }))
