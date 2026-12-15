import { CardId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import type { FrontendDiagnostic } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import "../src/theme.ts"
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { App } from "../src/App.tsx"
import { FrontendPreviewPanel } from "../src/frontend/preview-panel.tsx"
import { FrontendSandbox, setNativeViewOnly } from "../src/frontend/surfaces.tsx"
import { t } from "../src/i18n.ts"
import { boot, editCard, showCard } from "../src/pages.ts"
import { turn } from "../src/turn.ts"
import { composition, log, registry, updateComposition, working } from "../src/store.ts"
import { importCard } from "../src/wire.ts"
import { defects, quiet, tracked, until } from "./settle.ts"
import { postResult } from "./media-transport.ts"
import "../src/app.css"

const rawFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = tracked(rawFetch)

const FRONTEND_TEST_CARD = `id: frontend_provider_card
title: 沙箱契约卡
summary: 验证 Frontend Provider 稳定尾槽保活、安全沙箱与逃生开关。
version: "1.0"
source: hand
names:
  char: 理
fiction:
  - id: setting
    text: 石砌礼拜堂与花园长廊。
greetings:
  - text: 午后阳光透过彩窗洒在礼拜堂石阶上。
state:
  schema:
    type: object
    properties:
      favor: { type: integer, minimum: 0, maximum: 100 }
    required: [favor]
  initial: { favor: 15 }
lore: []
guard: []
theaters:
  - id: inner
    label: 心声
    text: 她的内心独白。
    schema: { type: string }
  - id: options
    label: 接下来
    surface: composer
    text: 三条建议。
    schema: { type: array, items: { type: string }, maxItems: 3 }
views:
  - id: hud
    label: 状态栏
    residency: latest
    consumes: [inner, options]
    html: |
      <details class="tv-fold" id="fold" open>
        <summary>状态 <span id="phase">idle</span></summary>
        <div id="favor"></div>
        <div id="prose"></div>
      </details>
    script: |
      const phaseEl = document.getElementById("phase")!
      const favorEl = document.getElementById("favor")!
      const proseEl = document.getElementById("prose")!
      const render = (snap: typeof tavern.current) => {
        phaseEl.textContent = snap.status.streaming ? "streaming" : snap.status.phase
        favorEl.textContent = String((snap.state as { favor?: number }).favor ?? 0)
        proseEl.textContent = snap.turn.prose
      }
      render(tavern.current)
      tavern.subscribe(render)
  - id: past_inner
    label: 往日心声
    residency: past
    consumes: [inner]
    html: '<div class="tv-card" id="val"></div>'
    script: |
      document.getElementById("val")!.textContent = String(tavern.current.value ?? "")
`

const STAGE_MECHANICS_CARD = `id: stage_mechanics_card
title: 全舞台机制卡
summary: "验证 surface: stage 全舞台接管、tavern.act 确定性机制循环与逃生开关。"
version: "1.0"
source: hand
fiction:
  - id: base
    text: 柜台后摆着一排药水。
greetings:
  - text: 欢迎来到商店。
state:
  schema:
    type: object
    properties:
      gold: { type: integer, minimum: 0, maximum: 999 }
      clicks: { type: integer, minimum: 0, "x-hidden": true }
    required: [gold, clicks]
  initial: { gold: 20, clicks: 0 }
logic: |
  export function act(state, action) {
    if (action.type === "buy") {
      return { state: { gold: state.gold - 5, clicks: state.clicks + 1 }, events: ["bought"] }
    }
    return state
  }
lore: []
guard: []
catalogs:
  - id: portraits
    kind: image
    items:
      - id: calm
        label: 平静
        focus: [0.5, 0.34]
views:
  - id: stage_app
    label: 商店舞台
    surface: stage
    html: '<div id="stage">stage</div>'
    script: |
      let patchCount = 0
      tavern.on("state:patch", (ev) => {
        if (ev.patches.length > 0) patchCount++
      })
      void (async () => {
        try {
          const [s1, s2] = await Promise.all([tavern.act("buy"), tavern.act("buy")])
          const ok =
            s1.state.gold === 15 &&
            s2.state.gold === 10 &&
            s2.state.clicks === 2 &&
            tavern.current.state.gold === 10 &&
            patchCount >= 1
          tavern.fill(ok ? "ACT_SERIAL_OK" : "ACT_MISMATCH:" + JSON.stringify({ s1: s1.state, s2: s2.state, cur: tavern.current.state, patchCount }))
        } catch (err) {
          tavern.fill("ACT_ERR:" + String(err))
        }
      })()
`

const failures: string[] = []
const require = (ok: unknown, label: string) => {
  if (!ok) failures.push(label)
}

const run = async () => {
  const bridge = installDiagnosticsBridge()
  bridge.begin()

  // 1. Isolated FrontendSandbox: synchronous tavern.current, CSP/sandbox security, fill, prose:delta & zero-reload state preservation.
  {
    const logs: string[] = []
    const diags: FrontendDiagnostic[] = []
    let filled = ""
    const probeView: ViewSpec = {
      id: ProductId.make("probe"),
      label: "Probe",
      html: `<details id="d"><summary>toggle</summary><span id="out"></span></details>`,
      script: `
        const syncOk = tavern.current.view.id === "probe" && (tavern.current.state as { hp: number }).hp === 10
        let parentBlocked = false
        try { void window.parent.document.title } catch { parentBlocked = true }
        let storageBlocked = false
        try { void window.localStorage.getItem("x") } catch { storageBlocked = true }
        const details = document.getElementById("d") as HTMLDetailsElement
        details.open = true
        let localCounter = 1
        let sawStreaming = false
        let sawDelta = ""
        tavern.on("prose:delta", (ev) => {
          localCounter++
          sawDelta += ev.delta
          console.log("DELTA:" + JSON.stringify({ localCounter, open: details.open, delta: sawDelta }))
        })
        tavern.on("status:change", (st) => {
          if (st.streaming) sawStreaming = true
          console.log("STATUS:" + JSON.stringify({ sawStreaming, streaming: st.streaming, localCounter, open: details.open }))
        })
        fetch("https://example.com/blocked").then(
          () => console.log("SEC:" + JSON.stringify({ syncOk, parentBlocked, storageBlocked, fetchBlocked: false })),
          () => console.log("SEC:" + JSON.stringify({ syncOk, parentBlocked, storageBlocked, fetchBlocked: true })),
        )
        tavern.fill("来自沙箱的填充")
      `,
    }

    const baseSnap = projectFrontendSnapshot({
      view: probeView,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false },
      state: { hp: 10 },
      turn: { id: 0, number: 0, prose: "" },
    })

    const [snap, setSnap] = createSignal(baseSnap)
    const [streamingProse, setStreamingProse] = createSignal<{ prose: string; turnNumber: number } | null>(null)
    const [status, setStatus] = createSignal(baseSnap.status)

    const host = document.createElement("div")
    document.body.append(host)
    const dispose = render(
      () => (
        <FrontendSandbox
          view={probeView}
          snapshot={snap()}
          streamingProse={streamingProse()}
          status={status()}
          onFill={(p) => {
            filled = p.text ?? ""
          }}
          onDiagnostic={(d) => {
            diags.push(d)
            if (d.kind === "console") logs.push(d.text)
          }}
        />
      ),
      host,
    )

    const frame = host.querySelector("iframe")
    require(Boolean(frame), "FrontendSandbox mounts an iframe")
    require(await until(
      () => logs.some((l) => l.startsWith("SEC:")),
      4000,
    ), `security & sync check ran (${JSON.stringify(logs)})`)
    const secLine = logs.find((l) => l.startsWith("SEC:"))!
    const sec = JSON.parse(secLine.slice(4)) as {
      syncOk: boolean
      parentBlocked: boolean
      storageBlocked: boolean
      fetchBlocked: boolean
    }
    require(sec.syncOk, "tavern.current is synchronously populated on script line 1")
    require(sec.parentBlocked, "sandbox physically blocks window.parent.document")
    require(sec.storageBlocked, "sandbox physically blocks localStorage")
    require(sec.fetchBlocked, "CSP connect-src 'none' physically blocks external fetch")
    require(await until(
      () => filled === "来自沙箱的填充",
      2000,
    ), `tavern.fill delivers text to host (${JSON.stringify(filled)})`)

    // Simulate streaming phase + prose:delta without reloading iframe.
    setStatus({ phase: "narrate", busy: true, streaming: true })
    setStreamingProse({ prose: "晚风拂过", turnNumber: 1 })
    require(await until(
      () => logs.some((l) => l.startsWith("DELTA:")) && logs.some((l) => l.startsWith("STATUS:")),
      3000,
    ), `prose:delta & status:change delivered (${JSON.stringify(logs)})`)
    const deltaPayload = JSON.parse(logs.findLast((l) => l.startsWith("DELTA:"))!.slice(6)) as {
      localCounter: number
      open: boolean
      delta: string
    }
    require(deltaPayload.open === true, "internal <details open> preserved across streaming")
    require(deltaPayload.localCounter === 2, "internal JS state preserved (iframe not reloaded)")
    require(deltaPayload.delta === "晚风拂过", `prose:delta payload matches (${deltaPayload.delta})`)
    require(host.querySelector("iframe") === frame, "iframe DOM reference is strictly identical")

    // Update snapshot after turn settles.
    setSnap({ ...baseSnap, state: { hp: 20 }, turn: { ...baseSnap.turn, id: 1, number: 1, prose: "晚风拂过。" } })
    setStatus({ phase: "idle", busy: false, streaming: false })
    await quiet()
    require(host.querySelector("iframe") === frame, "iframe DOM reference stays identical after snapshot update")

    dispose()
    host.remove()
  }

  // 2. Full Reader App integration: stable tail slot across a real turn + native view escape hatch.
  {
    setNativeViewOnly(false)
    await boot()
    const root = document.getElementById("root")!
    render(() => <App />, root)
    await quiet()

    const imported = await importCard(FRONTEND_TEST_CARD)
    await showCard(imported.id)
    await quiet()
    const beginBtn = document.querySelector<HTMLButtonElement>(".manifest button.begin")
    require(Boolean(beginBtn), "CardPage renders .begin button")
    beginBtn?.click()
    require(await until(
      () => registry.get(log).nodes.size >= 1 && !!document.querySelector(".frontend-latest-slot iframe"),
      5000,
    ), "opening mounts latest HUD in stable tail slot")

    const tailFrameBefore = document.querySelector<HTMLIFrameElement>(".frontend-latest-slot iframe")
    require(Boolean(tailFrameBefore), "tail slot iframe captured before turn")

    updateComposition({ text: "向她问好。" })
    turn.act()
    require(await until(
      () => !registry.get(working) && registry.get(log).nodes.size >= 2,
      8000,
    ), "turn settles with node 1")
    await quiet()

    const tailFrameAfter = document.querySelector<HTMLIFrameElement>(".frontend-latest-slot iframe")
    require(Boolean(
      tailFrameBefore && tailFrameAfter === tailFrameBefore,
    ), "latest iframe instance is strictly preserved across streaming -> record -> next turn")

    // Same-card story switch: starting a second story of the SAME card must tear down & rebuild the iframe instance.
    await showCard(imported.id)
    await quiet()
    const beginBtn2 = document.querySelector<HTMLButtonElement>(".manifest button.begin")
    require(Boolean(beginBtn2), "CardPage renders .begin button for second story")
    beginBtn2?.click()
    require(await until(() => {
      const nextFrame = document.querySelector<HTMLIFrameElement>(".frontend-latest-slot iframe")
      return Boolean(nextFrame && nextFrame !== tailFrameAfter)
    }, 5000), "switching to a new story of the same card rebuilds latest iframe (zero cross-story state leak)")

    // Escape hatch (FR-8 / DP-8): toggle native reading view in top bar.
    const escapeBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === t("side.nativeView"),
    )
    require(Boolean(escapeBtn), "top bar renders native reading view escape toggle")
    escapeBtn?.click()
    await quiet()
    require(!document.querySelector(".frontend-latest-slot"), "native view toggle hides sandbox immediately")
    require(escapeBtn?.getAttribute("aria-pressed") === "true", "escape toggle reflects aria-pressed=true")
    // Toggle back off.
    escapeBtn?.click()
    await quiet()
    require(Boolean(document.querySelector(".frontend-latest-slot iframe")), "toggling off restores sandbox")

    // 3. Wave 2 Stage takeover + Tier 2 tavern.act loop + escape hatch.
    const stageCard = await importCard(STAGE_MECHANICS_CARD)
    await showCard(stageCard.id)
    await quiet()
    const stageBegin = document.querySelector<HTMLButtonElement>(".manifest button.begin")
    require(Boolean(stageBegin), "Stage card renders .begin button")
    stageBegin?.click()
    require(await until(
      () => Boolean(document.querySelector(".frontend-stage iframe")),
      5000,
    ), "surface: stage takes over reader viewport")
    require(!document.querySelector(".scroll"), "native .scroll is hidden while stage view owns viewport")
    const serialOk = await until(() => {
      const head = registry.get(log).head
      const st =
        head !== null
          ? (registry.get(log).nodes.get(head)?.latestContext?.state as { gold?: number; clicks?: number } | undefined)
          : undefined
      return st?.gold === 10 && st?.clicks === 2 && registry.get(composition).text === "ACT_SERIAL_OK"
    }, 5000)
    const stageHead = registry.get(log).head
    const stageSt = stageHead !== null ? registry.get(log).nodes.get(stageHead)?.latestContext?.state : undefined
    require(serialOk, `rapid double tavern.act serializes cleanly (state=${JSON.stringify(stageSt)} comp=${JSON.stringify(registry.get(composition).text)})`)

    const stageEscape = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.getAttribute("aria-label") === t("side.nativeView"),
    )
    require(Boolean(stageEscape), "escape hatch remains accessible outside stage sandbox")
    stageEscape?.click()
    await quiet()
    require(!document.querySelector(".frontend-stage"), "escape hatch hides stage sandbox")
    require(Boolean(document.querySelector(".scroll")), "escape hatch restores native reading flow immediately")
    setNativeViewOnly(false)

    // Real Workshop entry: open card in Workshop and click the "frontend" tab (catches WorkshopTab union drift).
    await editCard(imported.id)
    await quiet()
    const frontendTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (b) => b.textContent?.trim() === t("workshop.tabFrontend"),
    )
    require(Boolean(frontendTab), "workshop renders frontend preview tab")
    frontendTab?.click()
    require(await until(
      () => Boolean(document.querySelector('[data-slot="frontend-preview"] iframe')),
      3000,
    ), "clicking workshop frontend tab mounts FrontendPreviewPanel iframe")
  }

  // 4. Wave 3 Workshop FrontendPreviewPanel: runtime-error & unknown tavern.media() diagnostics appear <100ms without crashing host.
  {
    const previewHost = document.createElement("div")
    document.body.append(previewHost)
    const disposePreview = render(
      () => (
        <FrontendPreviewPanel
          card={{
            id: CardId.make("diag-preview"),
            fiction: [],
            greetings: [{ text: "hello" }],
            lore: [],
            guard: [],
            views: [
              {
                id: ProductId.make("broken"),
                label: "Broken View",
                html: "<div>broken</div>",
                script: `
                  tavern.media("missing_cat", "nope")
                  throw new Error("intentional-sandbox-crash")
                `,
              },
            ],
          }}
        />
      ),
      previewHost,
    )
    require(await until(
      () =>
        Boolean(previewHost.querySelector('[data-kind="contract-warn"]')) &&
        Boolean(previewHost.querySelector('[data-kind="runtime-error"]')),
      3000,
    ), "workshop preview captures both contract-warn and runtime-error diagnostics without crashing host")
    disposePreview()
    previewHost.remove()
  }

  const diags = defects(bridge.end().diagnostics)
  require(diags.length === 0, `Solid diagnostics clean: ${JSON.stringify(diags)}`)
}

void run()
  .catch((e: Error) => {
    failures.push(e.stack ?? e.message)
  })
  .then(() => postResult({ failures }))
