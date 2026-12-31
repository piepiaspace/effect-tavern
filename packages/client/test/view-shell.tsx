import { NodeId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import { packCardZip, zipSource } from "@effect-tavern/runtime/src/bundle.ts"
import type { ViewSpec } from "@effect-tavern/runtime/src/frontend/schema.ts"
import { projectFrontendSnapshot } from "@effect-tavern/runtime/src/frontend/project.ts"
import type { InFlightDraftView } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import "../src/theme.ts"
import { render } from "@solidjs/web"
import { createSignal } from "solid-js"
import { App } from "../src/App.tsx"
import { FrontendSandbox } from "../src/frontend/surfaces.tsx"
import { boot, close, openStory, showCard } from "../src/pages.ts"
import { stories } from "../src/library.ts"
import * as tabs from "../src/tabs.ts"
import { turn } from "../src/turn.ts"
import { composition, updateComposition } from "../src/composition.ts"
import { log, working } from "../src/turn-state.ts"
import { revealing } from "../src/reveal.ts"
import { registry } from "../src/atom.ts"
import { page, tabs as tabsAtom } from "../src/tab-state.ts"
import { fetchDetail, fetchNodes, importCard } from "../src/wire.ts"
import { quiet, tracked, until } from "./settle.ts"
import { postResult } from "./media-transport.ts"
import type { InputCommand } from "./ui.ts"
import { t } from "../src/i18n.ts"
import "../src/app.css"

let failNextAct409 = false
let checkoutGate: Promise<void> | null = null
let checkoutSeen = false
const rawFetch = globalThis.fetch.bind(globalThis)
const baseTrackedFetch = tracked(rawFetch)
const interceptedFetch: typeof fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? init.body : ""
    if (failNextAct409 && body.includes('"kind":"act"')) {
      failNextAct409 = false
      return new Response(JSON.stringify({ error: "busy" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      })
    }
    if (checkoutGate && body.includes('"checkout"')) {
      const gate = checkoutGate
      checkoutGate = null
      checkoutSeen = true
      await gate
    }
    return baseTrackedFetch(input, init)
  },
  { preconnect: rawFetch.preconnect },
)
globalThis.fetch = interceptedFetch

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
      <details id="fold" open>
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
        proseEl.textContent = snap.turn?.prose ?? ""
      }
      render(tavern.current)
      tavern.subscribe(render)
  - id: past_inner
    label: 往日心声
    residency: past
    consumes: [inner]
    html: '<div id="val"></div>'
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
    return { state }
  }
lore: []
guard: []
views:
  - id: stage_app
    label: 商店舞台
    surface: stage
    html: '<div id="stage">stage</div>'
    script: |
      let patchCount = 0
      const timelineLog = []
      tavern.on("state:patch", (ev) => {
        if (ev.patches.length > 0) patchCount++
        timelineLog.push({ kind: "patch", gold: ev.after?.gold })
      })
      tavern.on("snapshot", (ev) => {
        if (ev.reason === "checkout") {
          timelineLog.push({ kind: "checkout", id: ev.snapshot.turn?.id, gold: ev.snapshot.state?.gold })
          tavern.fill("CHECKOUT_LOG:" + JSON.stringify(timelineLog))
        }
      })
      void (async () => {
        try {
          const s1 = await tavern.act("buy")
          // two writes decided on the same painted revision: the first lands, the second is refused stale and the view
          // is given the story as it stands
          const [raced, stale] = await Promise.allSettled([tavern.act("buy"), tavern.act("buy")])
          if (raced.status !== "fulfilled" || stale.status !== "rejected" || stale.reason.code !== "stale-revision") {
            tavern.fill("ACT_MISMATCH:" + JSON.stringify({ raced: raced.status, stale: stale.status === "rejected" ? stale.reason.code : "landed" }))
            return
          }
          const s2 = raced.value
          const sent = await tavern.advance({ input: "好。" })
          const afterSendAct = await tavern.act("buy")
          const ok =
            s1.state.gold === 15 &&
            s2.state.gold === 10 &&
            s2.state.clicks === 2 &&
            sent.turn.id !== s2.turn.id &&
            sent.turn.number === 2 &&
            sent.turn.parentId === s2.turn.id &&
            sent.state.gold === 10 &&
            afterSendAct.turn.id === sent.turn.id &&
            afterSendAct.state.gold === 5 &&
            tavern.current.state.gold === 5 &&
            patchCount >= 1
          if (!ok) {
            tavern.fill("ACT_MISMATCH:" + JSON.stringify({ s1: s1.state, s2: s2.state, sent: { id: sent.turn.id, n: sent.turn.number, state: sent.state }, afterSendAct: { id: afterSendAct.turn.id, state: afterSendAct.state }, cur: tavern.current.state, patchCount }))
            return
          }
          tavern.fill("ACT_SEND_OK:" + JSON.stringify({ rootId: s2.turn.id, childId: afterSendAct.turn.id }))
          // Wait for host to arm 409 fault injection via composer:change
          const waitForTrigger = (marker) => new Promise((resolve) => {
            const off = tavern.on("composer:change", (c) => {
              if (c.text === marker) { off(); resolve() }
            })
          })
          await waitForTrigger("RUN_409_TEST")
          let rejected = false
          try {
            await tavern.act("buy")
          } catch {
            rejected = true
          }
          const recovered = await tavern.act("buy")
          tavern.fill("ACT_409_RESULT:" + JSON.stringify({ rejected, gold: recovered.state.gold }))
        } catch (err) {
          tavern.fill("ACT_ERR:" + String(err))
        }
      })()
`

/** A greeting-free card whose stream and side dock ask to mount on an empty story, beside a dock whose guard fails
 *  there and one that does not ask. */
const EMPTY_STREAM_CARD = `id: empty_stream_card
title: 空故事江流
summary: 空故事按 mountOnEmpty 与起始状态守卫挂载。
version: "1.0"
source: hand
fiction: []
greetings: []
state:
  schema:
    type: object
    properties:
      gold: { type: integer, minimum: 0, maximum: 99 }
    required: [gold]
  initial: { gold: 20 }
lore: []
guard: []
views:
  - id: flow
    label: 江流
    surface: stream
    mountOnEmpty: true
    when: { path: gold, op: gte, value: 10 }
    html: '<div id="flow"></div>'
    script: |
      tavern.on("composer:change", (c) => {
        if (c.text === "GO_FLOW") void tavern.advance({ input: "出发" })
      })
  - id: ledger
    label: 账本
    surface: dock
    dock: side
    mountOnEmpty: true
    html: '<div>账本</div>'
  - id: rich
    label: 富余
    surface: dock
    dock: bottom
    frame: { height: 80 }
    mountOnEmpty: true
    when: { path: gold, op: gt, value: 50 }
    html: '<div>富余</div>'
  - id: later
    label: 之后
    surface: dock
    dock: top
    frame: { height: 60 }
    html: '<div>之后</div>'
`

/** A greeting-free card with one minimal stage: it takes the empty story, as it says. */
const MINIMAL_STAGE_CARD = `id: minimal_stage_card
title: 极简舞台
summary: 极简舞台只留一枚角落胶囊。
version: "1.0"
source: hand
fiction: []
greetings: []
lore: []
guard: []
views:
  - id: shop
    label: 商店
    surface: stage
    chrome: minimal
    mountOnEmpty: true
    html: '<div>shop</div>'
    script: |
      tavern.on("composer:change", (c) => {
        if (c.text === "OPEN_SHOP") void tavern.advance({ input: "开张" }).catch(() => {})
        if (c.text === "BREAK_SHOP") throw new Error("the till is stuck")
      })
`

const failures: string[] = []
const require = (ok: unknown, label: string) => {
  if (!ok) failures.push(label)
}

/** Begin on the card's page, once it can be pressed: it is disabled while a turn is in flight. */
const pressBegin = async (card: string) => {
  const key = () => document.querySelector<HTMLButtonElement>(".manifest button.begin:not(:disabled)")
  require(await until(key), `${card}'s page offers Begin`)
  key()?.click()
}

const model = (body: unknown) => rawFetch("/__fixture/model", { method: "POST", body: JSON.stringify(body) })
const keyNamed = (name: string, within: ParentNode = document) =>
  within.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
const capsule = () => document.querySelector<HTMLElement>(".stage-capsule")
const shown = (el: Element | null) => Boolean(el && !el.closest("[hidden]"))

/** The stage's way to the reader and back: its key (the capsule's, under minimal chrome) shows the reader with the
 *  host's chrome, and the strip's key brings the same stage frame back. */
const leaveAndReturn = async (label: string, mounted: Set<Element>) => {
  const frame = document.querySelector(".frontend-stage iframe")
  const minimal = Boolean(capsule())
  const leave = keyNamed(
    t("side.leaveStage"),
    minimal ? capsule()! : document.querySelector<HTMLElement>(".strip-end")!,
  )
  require(Boolean(frame) && Boolean(leave), `${label}: a way to the reader (${minimal ? "capsule" : "strip"})`)
  leave?.click()
  require(await until(
    () => !shown(frame) && shown(document.querySelector(".reader-body")),
  ), `${label}: the reader shows`)
  require(!capsule() &&
    !document.querySelector('.canvas[data-chrome="minimal"]'), `${label}: the host's chrome is back`)
  const back = keyNamed(t("side.returnToStage"), document.querySelector<HTMLElement>(".strip-end")!)
  require(Boolean(back), `${label}: the strip leads back to the stage`)
  back?.click()
  require(await until(() => shown(frame) && !document.querySelector(".reader-body")), `${label}: the stage again`)
  require(document.querySelector(".frontend-stage iframe") === frame && mounted.size === 1, `${label}: the same frame`)
  require(Boolean(capsule()) === minimal, `${label}: its chrome as before`)
}

const run = async () => {
  // 1. Isolated FrontendSandbox: full <!doctype html> with author theme (zero .tv-*), CSP, draft:delta, and the declared
  //    box it keeps whatever its content does.
  {
    const fills: string[] = []
    const probeView: ViewSpec = {
      id: ProductId.make("probe"),
      label: "Probe",
      frame: { height: 180 },
      html: `<!doctype html><html data-theme="author-own"><head><style>body{margin:0}#box{height:300px}</style></head><body><details id="d"><summary>toggle</summary><div id="box"></div></details></body></html>`,
      script: `
        const syncOk = tavern.current.view.id === "probe" && (tavern.current.state as { hp: number }).hp === 10
        const themePreserved = document.documentElement.dataset.theme === "author-own"
        let parentBlocked = false
        try { void window.parent.document.title } catch { parentBlocked = true }
        let storageBlocked = false
        try { void window.localStorage.getItem("x") } catch { storageBlocked = true }
        const details = document.getElementById("d") as HTMLDetailsElement
        details.open = true
        let localCounter = 1
        let sawStreaming = false
        let sawDelta = ""
        tavern.on("draft:delta", (ev) => {
          localCounter++
          sawDelta += ev.delta
          tavern.fill("DELTA:" + JSON.stringify({ localCounter, open: details.open, delta: sawDelta }))
        })
        // the run that ended wrote this turn: it stands on the view by the time the draft ends
        tavern.on("draft", (d) => {
          if (d === null) tavern.fill("ENDED:" + (tavern.current.turn?.id ?? "none"))
        })
        tavern.on("status:change", (st) => {
          if (st.streaming) sawStreaming = true
          tavern.fill("STATUS:" + JSON.stringify({ sawStreaming, streaming: st.streaming, localCounter, open: details.open }))
        })
        const checkImgBlocked = new Promise((resolve) => {
          const img = new Image()
          img.onload = () => resolve(false)
          img.onerror = () => resolve(true)
          img.src = "https://example.com/blocked.png"
        })
        const checkFetchBlocked = fetch("https://example.com/blocked").then(() => false, () => true)
        Promise.all([checkFetchBlocked, checkImgBlocked]).then(([fetchBlocked, imgBlocked]) => {
          tavern.fill("SEC:" + JSON.stringify({ syncOk, themePreserved, parentBlocked, storageBlocked, fetchBlocked, imgBlocked }))
        })
      `,
    }

    const baseSnap = projectFrontendSnapshot({
      view: probeView,
      latest: true,
      interactive: true,
      status: { phase: "idle", busy: false, streaming: false, runId: null },
      state: { hp: 10 },
      revision: "r.0",
      turn: null,
    })
    const run: InFlightDraftView = {
      runId: "run-1",
      parentId: null,
      targetNumber: 1,
      phase: "narrate",
      input: { text: "" },
      text: "",
      nodeId: null,
      state: null,
      derived: null,
      events: [],
      told: [],
    }

    const [compiled, setCompiled] = createSignal<string>()
    const [snap, setSnap] = createSignal(baseSnap)
    const [inFlight, setInFlight] = createSignal<InFlightDraftView | null>(null)
    const [draftText, setDraftText] = createSignal("")
    const [status, setStatus] = createSignal(baseSnap.status)

    const host = document.createElement("div")
    // in the viewport: Chrome does not render a cross-origin frame out of it, so its size would not be observed
    host.style.cssText = "position: fixed; inset: 0 0 auto 0; z-index: 1"
    document.body.append(host)
    const dispose = render(
      () => (
        <FrontendSandbox
          view={probeView}
          compiledScript={compiled()}
          snapshot={snap()}
          draft={inFlight()}
          draftText={draftText()}
          status={status()}
          onFill={(p) => {
            if (p.text) fills.push(p.text)
          }}
        />
      ),
      host,
    )

    const sandboxEl = host.querySelector<HTMLElement>(".frontend-sandbox")
    const frame = host.querySelector("iframe")
    require(Boolean(frame), "FrontendSandbox mounts an iframe")
    require(await until(
      () => fills.some((l) => l.startsWith("SEC:")),
      4000,
    ), `security & sync check ran (${JSON.stringify(fills)})`)
    const secLine = fills.find((l) => l.startsWith("SEC:"))!
    const sec = JSON.parse(secLine.slice(4)) as {
      syncOk: boolean
      themePreserved: boolean
      parentBlocked: boolean
      storageBlocked: boolean
      fetchBlocked: boolean
      imgBlocked: boolean
    }
    require(sec.syncOk, "tavern.current is synchronously populated on script line 1")
    require(sec.themePreserved, "full HTML document preserves its own data-theme attribute")
    require(sec.parentBlocked, "sandbox physically blocks window.parent.document")
    require(sec.storageBlocked, "sandbox physically blocks localStorage")
    require(sec.fetchBlocked, "CSP connect-src 'none' physically blocks external fetch")
    require(sec.imgBlocked, "CSP img-src physically blocks arbitrary external https images")

    // Its open 300px fold does not move the box: 180px as declared, the frame filling it.
    const box = sandboxEl?.getBoundingClientRect()
    const frameBox = frame?.getBoundingClientRect()
    require(box?.height === 180, `the declared box holds (${box?.height})`)
    require(frameBox?.height === 180 && frameBox.width === box?.width, `the frame fills its box (${frameBox?.height})`)

    // Simulate streaming phase + draft:delta without reloading iframe.
    setStatus({ phase: "narrate", busy: true, streaming: true, runId: "run-1" })
    setInFlight(run)
    await quiet()
    setDraftText("晚风拂过")
    require(await until(
      () => fills.some((l) => l.startsWith("DELTA:")) && fills.some((l) => l.startsWith("STATUS:")),
    ), `draft:delta & status:change delivered (${JSON.stringify(fills)})`)
    const deltaPayload = JSON.parse(fills.findLast((l) => l.startsWith("DELTA:"))!.slice(6)) as {
      localCounter: number
      open: boolean
      delta: string
    }
    require(deltaPayload.open === true, "internal <details open> preserved across streaming")
    require(deltaPayload.localCounter === 2, "internal JS state preserved (iframe not reloaded)")
    require(deltaPayload.delta === "晚风拂过", `draft:delta payload matches (${deltaPayload.delta})`)
    require(host.querySelector("iframe") === frame, "iframe DOM reference is strictly identical")

    // Update snapshot after turn settles.
    setInFlight(null)
    setSnap({
      ...baseSnap,
      revision: "r.1",
      state: { hp: 20 },
      turn: {
        id: 0,
        parentId: null,
        siblings: [0],
        number: 1,
        input: { text: "" },
        prose: "晚风拂过。",
        proseStatus: "generated",
        theaters: {},
        told: [],
        events: [],
        sources: [],
        illustrations: [],
        audio: [],
      },
    })
    setStatus({ phase: "idle", busy: false, streaming: false, runId: null })
    await quiet()
    require(host.querySelector("iframe") === frame, "iframe DOM reference stays identical after snapshot update")
    require(await until(() => fills.some((l) => l.startsWith("ENDED:"))), "the draft's end reaches the view")
    require(fills.includes(
      "ENDED:0",
    ), `the turn the run wrote reaches the view before its draft ends (${fills.filter((l) => l.startsWith("ENDED:")).join(", ")})`)

    setCompiled('tavern.fill("RECOMPILED")')
    require(await until(() => fills.includes("RECOMPILED")), "a new compilation replaces the running script")
    const mediaAt = (src: string) =>
      setSnap((s) => ({
        ...s,
        media: { ...s.media, bgm: { id: "song", label: "Song", src } },
      }))
    mediaAt("https://music.example/one")
    require(await until(
      () => !!frame?.srcdoc.includes("media-src data: blob:") && !!frame.srcdoc.includes("https://music.example/one"),
    ), "a new media origin rewrites the document")
    const withMusic = frame?.srcdoc
    mediaAt("https://music.example/two")
    await quiet()
    require(frame?.srcdoc === withMusic, "a new song at the same origin keeps the document")
    dispose()
    host.remove()
  }

  // 2. Full Reader App integration: prose -> latest view -> head actions order + stable tail slot across turns.
  {
    await boot()
    const root = document.getElementById("root")!
    render(() => <App />, root)
    await quiet()

    const imported = await importCard(FRONTEND_TEST_CARD)
    await showCard(imported.id)
    await quiet()
    await pressBegin("the imported card")
    require(await until(
      () => registry.get(log).nodes.size >= 1 && !!document.querySelector(".frontend-latest-slot iframe"),
    ), "opening mounts latest HUD in stable tail slot")

    const tailFrameBefore = document.querySelector<HTMLIFrameElement>(".frontend-latest-slot iframe")
    require(Boolean(tailFrameBefore), "tail slot iframe captured before turn")

    updateComposition({ text: "向她问好。" })
    turn.act()
    require(await until(() => !registry.get(working) && registry.get(log).nodes.size >= 2), "turn settles with node 1")
    // the reader draws the prose out after the store has it, then the node takes the draft's place
    require(await until(() => !registry.get(revealing)), "the reader has drawn the turn")
    await quiet()

    const tailFrameAfter = document.querySelector<HTMLIFrameElement>(".frontend-latest-slot iframe")
    require(Boolean(
      tailFrameBefore && tailFrameAfter === tailFrameBefore,
    ), "latest iframe instance is strictly preserved across streaming -> record -> next turn")

    // Verify reading flow order: head prose section -> latest view slot -> head actions footer (no footer stranded in the middle).
    const headSec = document.querySelector<HTMLElement>(`#node-${registry.get(log).head}`)
    const latestSlot = document.querySelector<HTMLElement>(".frontend-latest-slot")
    const headFooter = document.querySelector<HTMLElement>(".head-actions > footer.actions")
    require(Boolean(
      headSec &&
      latestSlot &&
      headFooter &&
      !headSec.querySelector("footer.actions") &&
      Boolean(headSec.compareDocumentPosition(latestSlot) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      Boolean(latestSlot.compareDocumentPosition(headFooter) & Node.DOCUMENT_POSITION_FOLLOWING),
    ), "reading flow places latest view between head prose and head actions footer")

    // Same-card story switch: starting a second story of the SAME card must tear down & rebuild the iframe instance.
    await showCard(imported.id)
    await quiet()
    await pressBegin("the imported card")
    require(await until(() => {
      const nextFrame = document.querySelector<HTMLIFrameElement>(".frontend-latest-slot iframe")
      return Boolean(nextFrame && nextFrame !== tailFrameAfter)
    }), "switching to a new story of the same card rebuilds latest iframe (zero cross-story state leak)")

    // 3. An empty, greeting-free story opens directly on its stage. previewAct runs the card's act on the starting state
    //    in the story's session without creating a node, then an explicit tavern.advance creates the root.
    const emptyStageCard = await importCard(
      [
        "id: empty_stage_preview_card",
        "title: 空故事预览",
        "summary: 空故事先预览机制状态，玩家明确推进后才建立根节点。",
        'version: "1.0"',
        "source: hand",
        "fiction: []",
        "greetings: []",
        "state:",
        "  schema:",
        "    type: object",
        "    properties:",
        "      gold: { type: integer, minimum: 0, maximum: 99 }",
        "    required: [gold]",
        "  initial: { gold: 20 }",
        "logic: |",
        "  export function act(state, action) {",
        '    return action.type === "inspect" ? { state: { gold: state.gold + 1 } } : { state }',
        "  }",
        "lore: []",
        "guard: []",
        "theaters:",
        "  - id: inventory",
        "    label: Inventory",
        "    text: Inventory contents.",
        "    schema: { type: string }",
        "views:",
        "  - id: empty_stage",
        "    label: Empty-story preview",
        "    surface: stage",
        "    mountOnEmpty: true",
        "    consumes: [inventory]",
        "    html: '<button id=\"confirm\">Confirm</button>'",
        "    script: |",
        "      void (async () => {",
        "        try {",
        "          const before = tavern.current",
        '          const preview = await tavern.previewAct("inspect")',
        "          if (before.state.gold !== 20 || preview.state.gold !== 21) {",
        '            tavern.fill("EMPTY_PREVIEW_FAILED:" + JSON.stringify({ turn: before.turn, state: before.state, preview }))',
        "            return",
        "          }",
        '          tavern.fill("EMPTY_PREVIEW_READY:" + JSON.stringify({ turn: before.turn, state: before.state, preview }))',
        "          await new Promise((resolve) => setTimeout(resolve, 5000))",
        "          void tavern.advance({",
        '            input: "开始",',
        '            prose: "故事从这里开始。",',
        "            stages: { lookup: false, narrate: false, polish: false, record: false, theater: false, offstage: false, dream: false }",
        "          })",
        '          .then((started) => tavern.fill("EMPTY_ADVANCED:" + JSON.stringify({ turn: started.turn, state: started.state })))',
        "        } catch (error) {",
        '          tavern.fill("EMPTY_PREVIEW_ERROR:" + String(error))',
        "        }",
        "      })()",
      ].join("\n"),
    )
    await showCard(emptyStageCard.id)
    await quiet()
    await pressBegin("the empty-story preview card")
    require(await until(() =>
      registry.get(composition).text.startsWith("EMPTY_PREVIEW_READY:"),
    ), `empty stage previews its starting state (${JSON.stringify(registry.get(composition).text)})`)
    await fetchNodes()
    require(registry.get(log).nodes.size === 0 &&
      registry.get(log).head === null, "previewAct leaves the empty story without a persisted node")
    const emptyFrame = document.querySelector(".frontend-stage iframe")
    require(Boolean(emptyFrame) && !document.querySelector(".scroll"), "the empty story is the stage's, no native flow")
    require(await until(
      () => registry.get(log).nodes.size === 1,
    ), `explicit tavern.advance creates the empty story's root (nodes=${JSON.stringify([...registry.get(log).nodes.values()].map((node) => ({ id: node.id, parent: node.parent, input: node.input, prose: node.prose })))})`)
    await fetchNodes()
    require(document.querySelector(".frontend-stage iframe") ===
      emptyFrame, "the first advance keeps the stage's frame")
    require(registry.get(log).nodes.size === 1 &&
      registry.get(log).head !==
        null, `the first node is persisted only after explicit advance (size=${registry.get(log).nodes.size}, head=${registry.get(log).head}, nodes=${JSON.stringify([...registry.get(log).nodes.values()].map((node) => ({ id: node.id, parent: node.parent, input: node.input, prose: node.prose })))})`)

    // 3b. An empty story mounts a stream or a dock by mountOnEmpty and the starting state's guards, judged by the server;
    //     one that does not ask is the native opening's. The stream's first advance keeps its frame, and the views of a
    //     head join it then.
    const emptyStreamCard = await importCard(EMPTY_STREAM_CARD)
    await showCard(emptyStreamCard.id)
    await quiet()
    await pressBegin("the empty-story stream card")
    const flowFrame = () => document.querySelector(".frontend-stream iframe")
    const docked = (id: string) => Boolean(document.querySelector(`.frontend-dock [data-view-id="${id}"] iframe`))
    require(await until(
      () => Boolean(flowFrame()) && docked("ledger"),
    ), "an empty story mounts the stream and dock that ask")
    require(registry.get(log).head === null && !document.querySelector(".scroll"), "on an empty story, no native flow")
    require(!docked("rich") && !docked("later"), "a dock whose guard fails, or that does not ask, waits for a head")
    const emptyFlow = flowFrame()
    await model({ clear: true, turns: [{ prose: "雾里有船。" }] })
    updateComposition({ text: "GO_FLOW" })
    require(await until(
      () => registry.get(log).nodes.size === 1 && !registry.get(working),
      10_000,
    ), "the stream's advance lands")
    require(await until(() => docked("later")), "a head brings the dock that waited for one")
    require(flowFrame() === emptyFlow && !docked("rich"), "the same stream frame, and the failing guard still holds")

    const nativeCard = await importCard(
      EMPTY_STREAM_CARD.replace("id: empty_stream_card", "id: native_opening_card").replaceAll(
        "    mountOnEmpty: true\n",
        "",
      ),
    )
    await showCard(nativeCard.id)
    await quiet()
    await pressBegin("the card whose views do not ask")
    require(await until(
      () => registry.get(log).head === null && Boolean(document.querySelector(".scroll")),
    ), "the native opening")
    require(!flowFrame() && !document.querySelector(".frontend-dock"), "with no stream and no dock on it")

    // 4. Stage takeover + Tier 2 tavern.act + send->act save isolation + 409 recovery + atomic checkout + tab nav.
    const stageCard = await importCard(STAGE_MECHANICS_CARD)
    await showCard(stageCard.id)
    await quiet()
    const stageFrames = new Set<Element>()
    const mounts = new MutationObserver(() => {
      for (const el of document.querySelectorAll(".frontend-stage iframe")) stageFrames.add(el)
    })
    mounts.observe(root, { childList: true, subtree: true })
    await pressBegin("the stage card")
    require(await until(() =>
      Boolean(document.querySelector(".frontend-stage iframe")),
    ), "surface: stage takes over reader viewport")
    require(!document.querySelector(".scroll"), "native .scroll is hidden while stage view owns viewport")
    const sendActOk = await until(() => registry.get(composition).text.startsWith("ACT_SEND_OK:"))
    const sendActText = registry.get(composition).text
    mounts.disconnect()
    require(stageFrames.size === 1, `a new story mounts its stage once (got ${stageFrames.size})`)
    require(sendActOk, `rapid act + send + act completes on new head (comp=${JSON.stringify(sendActText)})`)
    if (sendActOk) {
      const { rootId, childId } = JSON.parse(sendActText.slice("ACT_SEND_OK:".length)) as {
        rootId: number
        childId: number
      }
      // Verify server-side persisted node states: node 0 MUST stay at gold=10, node 1 at gold=5.
      const detail0 = await fetchDetail(NodeId.make(rootId))
      const detail1 = await fetchDetail(NodeId.make(childId))
      const gold0 = (detail0.afterState as { gold?: number } | undefined)?.gold
      const gold1 = (detail1.afterState as { gold?: number } | undefined)?.gold
      require(gold0 === 10, `node 0 gold preserved at 10 (got ${gold0})`)
      require(gold1 === 5, `node 1 gold committed at 5 (got ${gold1})`)

      // HTTP 409 rejects RPC Promise immediately without deadlocking the next valid tavern.act.
      failNextAct409 = true
      updateComposition({ text: "RUN_409_TEST" })
      const got409 = await until(() => registry.get(composition).text.startsWith("ACT_409_RESULT:"))
      const res409Text = registry.get(composition).text
      require(got409, `409 rejection + recovery completed (comp=${JSON.stringify(res409Text)})`)
      if (got409) {
        const res409 = JSON.parse(res409Text.slice("ACT_409_RESULT:".length)) as { rejected: boolean; gold: number }
        require(res409.rejected === true, "HTTP 409 rejects tavern.act Promise")
        require(res409.gold === 0, `subsequent tavern.act succeeds after 409 (gold=${res409.gold})`)
      }

      // Create sibling branch (node 2, gold=10) via swipe, then gated checkout back to childId (node 1, gold=0).
      turn.swipe(NodeId.make(childId))
      require(await until(
        () => !registry.get(working) && registry.get(log).nodes.size >= 3 && registry.get(log).head !== childId,
      ), "swipe creates sibling branch")
      let releaseCheckout!: () => void
      checkoutSeen = false
      checkoutGate = new Promise<void>((r) => {
        releaseCheckout = r
      })
      turn.checkout(NodeId.make(childId))
      require(await until(() => checkoutSeen), "checkout request intercepted while in flight")
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      require(!registry
        .get(composition)
        .text.startsWith(
          "CHECKOUT_LOG:",
        ), `no premature checkout emitted before server response (comp=${JSON.stringify(registry.get(composition).text)})`)
      releaseCheckout()
      const gotCheckout = await until(() => registry.get(composition).text.startsWith("CHECKOUT_LOG:"))
      const checkoutText = registry.get(composition).text
      require(gotCheckout, `atomic checkout observed (comp=${JSON.stringify(checkoutText)})`)
      if (gotCheckout) {
        const entries = JSON.parse(checkoutText.slice("CHECKOUT_LOG:".length)) as Array<{
          kind: string
          id?: number
          gold?: number
        }>
        const checkouts = entries.filter((e) => e.kind === "checkout")
        const lastCheckout = checkouts.at(-1)
        const afterCheckoutPatches = entries
          .slice(entries.lastIndexOf(lastCheckout!) + 1)
          .filter((e) => e.kind === "patch")
        require(checkouts.length === 1 &&
          lastCheckout?.id === childId &&
          lastCheckout?.gold === 0, `single atomic checkout with full gold=0 (checkouts=${JSON.stringify(checkouts)})`)
        require(afterCheckoutPatches.length ===
          0, `no spurious state:patch after checkout (entries=${JSON.stringify(entries)})`)
      }

      // Host tab management works cleanly while stage owns the viewport (no scrollTop null crash).
      const beforeTab = registry.get(tabsAtom).active
      let tabErr: unknown = null
      try {
        await tabs.add()
        const addedTab = registry.get(tabsAtom).active
        await tabs.select(beforeTab)
        await tabs.remove(addedTab)
      } catch (e) {
        tabErr = e
      }
      require(tabErr === null, `host tab add/select/remove works under stage takeover (err=${String(tabErr)})`)
    }

    // The default chrome's key, with the reader's own: the reader beneath, then the same stage again.
    await leaveAndReturn("the default stage", stageFrames)

    // 5. Conditional stage view (when: gold > 0) unmounts cleanly once gold drops to 0.
    const conditionalStageCard = await importCard(`id: conditional_stage_card
title: 条件舞台卡
summary: 验证 when 条件失效后条件舞台正确卸载。
version: "1.0"
source: hand
fiction:
  - id: base
    text: 柜台。
greetings:
  - text: 开始。
state:
  schema:
    type: object
    properties:
      gold: { type: integer, minimum: 0, maximum: 99 }
    required: [gold]
  initial: { gold: 5 }
logic: |
  export function act(state, action) {
    if (action.type === "spend") return { state: { gold: 0 } }
    return { state }
  }
lore: []
guard: []
views:
  - id: cond_stage
    label: 条件舞台
    surface: stage
    when: { path: "/gold", op: gt, value: 0 }
    html: '<div id="cond">active</div>'
    script: |
      void tavern.act("spend")
`)
    await showCard(conditionalStageCard.id)
    await quiet()
    await pressBegin("the conditional stage card")
    // its own story: the one before it has three nodes, and no stage either while this one is on its way
    require(await until(
      () =>
        registry.get(log).nodes.size === 1 &&
        !registry.get(working) &&
        !document.querySelector(".frontend-stage") &&
        Boolean(document.querySelector(".scroll")),
    ), "conditional stage view unmounts cleanly when `when` becomes false")

    // 5b. A minimal stage on an empty story: the window is the stage's but for a corner capsule, which holds the way to the
    //     reader, no Inspector until there is a node, and the run in flight with its Stop while one runs.
    const minimalCard = await importCard(MINIMAL_STAGE_CARD)
    await showCard(minimalCard.id)
    await quiet()
    const minimalFrames = new Set<Element>()
    const seen = new MutationObserver(() => {
      for (const el of document.querySelectorAll(".frontend-stage iframe")) minimalFrames.add(el)
    })
    seen.observe(root, { childList: true, subtree: true })
    await pressBegin("the minimal stage card")
    require(await until(() =>
      Boolean(document.querySelector(".frontend-stage iframe") && capsule()),
    ), "the minimal stage and its capsule")
    require(!document.querySelector(".strip-end, .stage-keys, .scroll"), "no strip, keys or reader beside it")
    require(Boolean(
      document.querySelector('.canvas[data-chrome="minimal"]'),
    ), "the canvas gives the stage its whole box")
    require(keyNamed(t("side.inspector"), capsule()!)?.disabled &&
      Boolean(keyNamed(t("side.navigation"), capsule()!)) &&
      Boolean(keyNamed(t("common.timeline"), capsule()!)) &&
      !keyNamed(t("composer.stop"), capsule()!), "idle and empty: the ways about, nothing to stop or inspect")
    require(!keyNamed(t("side.leaveStage")), "the first frame is the stage's: no reader to leave it for")
    // the empty story entered again is the stage, not the card's page
    const emptyId = registry.get(stories)!.current!
    await tabs.add()
    await openStory(emptyId)
    await quiet()
    require(registry.get(page) === "reader" && Boolean(capsule()), "the empty story is entered on its stage")
    minimalFrames.clear()
    for (const el of document.querySelectorAll(".frontend-stage iframe")) minimalFrames.add(el)
    await model({ clear: true, turns: [{ prose: "开张。".repeat(40), narrateDelay: 60 }] })
    updateComposition({ text: "OPEN_SHOP" })
    require(await until(
      () => registry.get(working) && Boolean(keyNamed(t("composer.stop"), capsule()!)),
    ), "a run shows its Stop in the capsule")
    keyNamed(t("composer.stop"), capsule()!)?.click()
    require(await until(() => !registry.get(working), 10_000), "and the Stop stops it")
    await model({ clear: true, turns: [{ prose: "开张了。" }] })
    updateComposition({ text: "OPEN_SHOP" })
    require(await until(
      () => registry.get(log).head !== null && !registry.get(working),
      10_000,
    ), "the stage's first turn lands")
    require(registry.get(log).head === 0, `the first turn is #0 (${registry.get(log).head})`)
    require(await until(
      () => keyNamed(t("side.inspector"), capsule()!)?.disabled === false,
    ), "a node opens the Inspector")
    keyNamed(t("side.inspector"), capsule()!)?.click()
    require(await until(() => Boolean(document.querySelector(".inspect"))), "the Inspector draws turn #0")
    require(!capsule() && document.querySelector(".frontend-stage iframe") !== null, "over the stage, kept under it")
    close()
    require(await until(() => Boolean(capsule())), "and back to the stage")
    seen.disconnect()
    await leaveAndReturn("the minimal stage", minimalFrames)

    // a run that fails under the stage says so by the capsule, and is put away there
    await model({ clear: true, turns: [{ fail: "upstream" }] })
    updateComposition({ text: "" })
    await quiet() // the view hears one change a frame
    updateComposition({ text: "OPEN_SHOP" })
    const said = () => document.querySelector<HTMLElement>(".stage-corner > :is(.error, .settlement)")
    require(await until(() => !registry.get(working) && Boolean(said()), 10_000), "a failed run is said by the capsule")
    await model({ clear: true, turns: [{ prose: "又开张了。", canned: { inner: "静", options: ["等客"] } }] })
    keyNamed(t("readings.retryStage", { stage: t("settings.stageNarrate") }), said()!)?.click()
    require(await until(() => !registry.get(working) && !said(), 10_000), "and retried there")

    // what the view's own script fails at is behind a key of its own
    require(!keyNamed(t("side.faults")), "no faults, no key")
    updateComposition({ text: "BREAK_SHOP" })
    require(await until(() => Boolean(keyNamed(t("side.faults"), capsule()!))), "a view's error brings its key")
    keyNamed(t("side.faults"), capsule()!)?.click()
    require(await until(() =>
      Boolean(document.querySelector(".faults-pop")?.textContent?.includes("the till is stuck")),
    ), "which says what it was")
    keyNamed(t("side.faults"), capsule()!)?.click()

    // On a wide window the capsule's key opens the sidebar in the shared modal Drawer over the stage, which keeps its
    // box and its document, and the shell's shortcuts still answer.
    const narrow = { width: innerWidth, height: innerHeight }
    const input = (cmd: InputCommand) => rawFetch("/__input", { method: "POST", body: JSON.stringify(cmd) })
    await input({ kind: "size", width: 1280, height: 800 })
    const side = () => document.querySelector<HTMLElement>("aside.side")
    const bareDlg = () => document.querySelector<HTMLElement>('.bare-nav-drawer[role="dialog"]')
    const canvas = () => document.querySelector<HTMLElement>(".canvas")!
    require(await until(() => Boolean(side()?.inert)), "a wide minimal stage tucks the sidebar away")
    require(!document.querySelector(".peek-scrim"), "no legacy .peek-scrim element")
    const box = () => JSON.stringify(document.querySelector(".frontend-stage iframe")!.getBoundingClientRect())
    await quiet()
    const whole = box()
    require(document.querySelector(".frontend-stage iframe")!.clientWidth === 1280, "the stage is the whole window")
    const navKey = () => keyNamed(t("side.navigation"), capsule()!)
    navKey()?.click()
    require(await until(
      () => Boolean(bareDlg()) && bareDlg()!.contains(document.activeElement),
    ), "its key opens the sidebar modal drawer and gives it the focus")
    require(bareDlg()!.getAttribute("aria-modal") === "true" &&
      bareDlg()!.getAttribute("aria-label") ===
        t("side.navigation"), "bare navigation drawer exposes modal semantics and localized label")
    require(box() === whole, "over the stage, not beside it")
    // Tab and Shift+Tab stay inside the bare navigation drawer
    for (let i = 0; i < 6; i++) {
      await input({ kind: "key", key: "Tab" })
      require(bareDlg()!.contains(document.activeElement), `bare nav Tab #${i + 1} stays inside drawer`)
    }
    await input({ kind: "key", key: "Tab", shift: true })
    require(bareDlg()!.contains(document.activeElement), "bare nav Shift+Tab stays inside drawer")
    await input({ kind: "key", key: "Escape" })
    require(await until(
      () => !bareDlg() && document.activeElement === navKey(),
    ), "Escape puts it away and the focus back")
    navKey()?.click()
    await until(() => Boolean(bareDlg()))
    await quiet()
    // opened by its key, it stays while the pointer comes and goes
    const dlg = bareDlg()!
    dlg.dispatchEvent(new PointerEvent("pointerenter"))
    dlg.dispatchEvent(new PointerEvent("pointerleave", { relatedTarget: document.querySelector(".stage") }))
    require(!(await until(() => !bareDlg(), 450)), "the pointer leaving a sidebar its key opened leaves it there")
    const story = registry.get(stories)!.current
    bareDlg()!.querySelector<HTMLElement>(".back-shelf")!.click()
    require(await until(
      () => bareDlg()?.querySelector('.sidebar[data-layer="shelf"]') !== null,
    ), "the shelf is looked over from the story")
    require(registry.get(page) === "reader" &&
      registry.get(stories)!.current === story &&
      Boolean(capsule()), "which stays open on its stage")
    const up = (el: ParentNode | null | undefined) => el?.querySelector<HTMLElement>(".back-shelf")
    require(up(bareDlg())?.textContent === t("home.tab"), "and the level above the shelf is home")
    bareDlg()!.querySelector<HTMLElement>(".shelf-item[aria-current]")!.click()
    require(await until(
      () => bareDlg()?.querySelector('.sidebar[data-layer="workspace"]') !== null,
    ), "the open card on the shelf leads back into its workspace")
    require(Boolean(bareDlg()) && Boolean(capsule()), "over the same stage")
    up(bareDlg())!.click()
    await until(() => bareDlg()?.querySelector('.sidebar[data-layer="shelf"]') !== null)
    await input({ kind: "click", x: 900, y: 500 })
    require(await until(() => !bareDlg()), "so does a press on the backdrop beside it")
    require(await until(() => document.activeElement === navKey()), "backdrop click restores focus to navKey")
    navKey()?.click()
    require(await until(
      () => bareDlg()?.querySelector('.sidebar[data-layer="workspace"]') !== null,
    ), "reopened, the sidebar is on the stage's card again")
    await input({ kind: "key", key: "Escape" })
    await until(() => !bareDlg())
    const aside = side()!
    const mac = /Mac/.test(navigator.platform)
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "k",
        code: "KeyK",
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      }),
    )
    const palette = () => document.querySelector<HTMLElement>(".cmd-dialog")
    require(await until(() =>
      Boolean(palette()?.checkVisibility({ visibilityProperty: true })),
    ), "the palette opens over the stage")
    const at = palette()?.getBoundingClientRect()
    require(at &&
      at.width > 300 &&
      at.left > 0 &&
      at.right < 1280 &&
      at.top >= 0, `and stands in the window (${JSON.stringify(at)})`)
    await input({ kind: "key", key: "Escape" })
    require(await until(() => !palette()), "and closes")
    require([...document.querySelectorAll(".frontend-stage iframe")].every((el) =>
      minimalFrames.has(el),
    ), "the same document throughout")
    // the edge floats it for the pointer alone: a popup of its own holds it, the stage puts it away
    document.querySelector(".edge")!.dispatchEvent(new PointerEvent("pointerenter"))
    require(await until(() => canvas().dataset.peek === "true"), "the edge floats the sidebar")
    const popup = document.body.appendChild(document.createElement("div"))
    aside.dispatchEvent(new PointerEvent("pointerleave", { relatedTarget: popup }))
    require(!(await until(() => canvas().dataset.peek === "false", 450)), "onto its popup, it stays")
    popup.remove()
    document.querySelector(".stage")!.dispatchEvent(new PointerEvent("pointerenter"))
    require(await until(() => canvas().dataset.peek === "false"), "onto the stage, it goes")
    await input({ kind: "size", ...narrow })
    await quiet()

    // the phone's drawer looks over the shelf the same way, the story kept under it
    keyNamed(t("side.navigation"), capsule()!)?.click()
    const drawer = () => document.querySelector<HTMLElement>(".sidebar")
    require(await until(() => Boolean(drawer()?.querySelector(".back-shelf"))), "the capsule's key opens the drawer")
    drawer()!.querySelector<HTMLElement>(".back-shelf")!.click()
    require(await until(() => drawer()?.dataset.layer === "shelf"), "its shelf is looked over")
    require(registry.get(page) === "reader" && registry.get(stories)!.current === story, "and the story stays open")
    await input({ kind: "key", key: "Escape" })
    require(await until(() => !drawer()), "the drawer closes on it")
    require([...document.querySelectorAll(".frontend-stage iframe")].every((el) =>
      minimalFrames.has(el),
    ), "in the same document")
    // and home is one level further up
    keyNamed(t("side.navigation"), capsule()!)?.click()
    require(await until(() => up(drawer())?.textContent === t("side.allCards")), "the drawer opens on the workspace")
    up(drawer())!.click()
    require(await until(() => up(drawer())?.textContent === t("home.tab")), "the shelf, then home")
    up(drawer())!.click()
    require(await until(() => registry.get(page) === "home" && !drawer()), "from a stage with no strip of its own")
    await quiet()

    // 6. Bundled audio in opaque srcdoc sandbox (<audio> via /__media/*.wav with Range/CORS) + symmetric .zip export.
    const makeWav = (samples = 800, rate = 8000): Uint8Array => {
      const dataLen = samples * 2
      const buf = new Uint8Array(44 + dataLen)
      const v = new DataView(buf.buffer)
      const put = (at: number, s: string) => {
        for (let i = 0; i < s.length; i++) buf[at + i] = s.charCodeAt(i)
      }
      put(0, "RIFF")
      v.setUint32(4, 36 + dataLen, true)
      put(8, "WAVE")
      put(12, "fmt ")
      v.setUint32(16, 16, true)
      v.setUint16(20, 1, true)
      v.setUint16(22, 1, true)
      v.setUint32(24, rate, true)
      v.setUint32(28, rate * 2, true)
      v.setUint16(32, 2, true)
      v.setUint16(34, 16, true)
      put(36, "data")
      v.setUint32(40, dataLen, true)
      return buf
    }
    const wavBytes = makeWav()
    const mediaZip = packCardZip({
      cardText: `id: sandbox_media_card
title: 沙箱媒体卡
summary: 验证不透明沙箱内加载随包音频并对称导出 .zip。
version: "1.0"
source: hand
fiction:
  - id: base
    text: 钟楼。
greetings:
  - text: 钟声响起。
lore: []
guard: []
catalogs:
  - id: sfx
    kind: audio
    baseUrl: audio
    items:
      - id: chime
        label: 钟声
        variants: [chime.wav]
views:
  - id: audio_probe
    label: 音频探针
    surface: inline
    html: '<audio id="a" preload="metadata"></audio>'
    script: |
      const item = tavern.media("sfx", "chime")
      const el = document.getElementById("a") as HTMLAudioElement
      if (item?.src) {
        el.addEventListener("loadedmetadata", () => {
          tavern.fill("MEDIA:" + JSON.stringify({ src: item.src, duration: el.duration }))
        })
        el.addEventListener("error", () => {
          tavern.fill("MEDIA:ERROR")
        })
        el.src = item.src
      } else {
        tavern.fill("MEDIA:MISSING")
      }
`,
      assets: [["audio/chime.wav", wavBytes]],
    })
    const mediaCard = await importCard(mediaZip.slice().buffer)
    await showCard(mediaCard.id)
    await quiet()
    await pressBegin("the sandbox media card")
    require(await until(() =>
      registry.get(composition).text.startsWith("MEDIA:"),
    ), `sandbox bundled audio loaded (got ${JSON.stringify(registry.get(composition).text)})`)
    const mediaMsg = registry.get(composition).text
    require(mediaMsg.startsWith("MEDIA:{"), `sandbox audio decoded cleanly (got ${mediaMsg})`)
    if (mediaMsg.startsWith("MEDIA:{")) {
      const parsed = JSON.parse(mediaMsg.slice(6)) as { src: string; duration: number }
      require(parsed.src.includes("/__media/") &&
        parsed.src.endsWith(".wav"), `audio src uses /__media/*.wav: ${parsed.src}`)
      require(Number.isFinite(parsed.duration) && parsed.duration > 0, `audio duration > 0 (got ${parsed.duration})`)
    }
    const exported = await rawFetch(`/api/cards/${mediaCard.id}/export`)
    require(exported.ok && exported.headers.get("content-type") === "application/zip", "export returns application/zip")
    const exportedBytes = new Uint8Array(await exported.arrayBuffer())
    const roundtripped = await zipSource(exportedBytes).readAsset("audio/chime.wav")
    require(roundtripped.byteLength === wavBytes.byteLength &&
      roundtripped.every((b, i) => b === wavBytes[i]), "exported .zip carries identical audio/chime.wav bytes")
  }
}

void run()
  .catch((e: Error) => {
    failures.push(e.stack ?? e.message)
  })
  .then(() => postResult({ failures }))
