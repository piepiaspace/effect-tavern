import { ProductId } from "@effect-tavern/runtime/src/ids.ts"
import type { FrontendDiagnostic } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import "../src/theme.ts"
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { App } from "../src/App.tsx"
import { FrontendSandbox, setNativeViewOnly } from "../src/frontend/surfaces.tsx"
import { t } from "../src/i18n.ts"
import { boot, showCard } from "../src/pages.ts"
import { turn } from "../src/turn.ts"
import { log, registry, updateComposition, working } from "../src/store.ts"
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
  }

  const diags = defects(bridge.end().diagnostics)
  require(diags.length === 0, `Solid diagnostics clean: ${JSON.stringify(diags)}`)
}

void run()
  .catch((e: Error) => {
    failures.push(e.stack ?? e.message)
  })
  .then(() => postResult({ failures }))
