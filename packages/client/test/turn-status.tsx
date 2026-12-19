import { render } from "@solidjs/web"
import { createSignal, flush, Show } from "solid-js"
import { Draft } from "../src/App.tsx"
import { read } from "../src/bridge.ts"
import { t } from "../src/i18n.ts"
import { RecordSheet } from "../src/turn-record.tsx"
import { refit, shrinkwrap } from "../src/shrinkwrap.ts"
import { apply, clear, running } from "../src/story-events.ts"
import { draft, draftText, error, lost, runNode, stage } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { leadKind, settleKind, TurnStatus, type TurnStatusKind } from "../src/turn-status.tsx"
import "../src/app.css"
import { runBrowserFixture } from "./fixture-runner.ts"
import { timelineNode } from "./fixtures.ts"

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))

runBrowserFixture(async ({ check }) => {
  // Pure mapping for the three moments (#208)
  check(leadKind(null, {}) === "waiting", "null phase maps to waiting")
  check(leadKind("lookup", {}) === "lookup", "lookup phase maps to lookup")
  check(leadKind("direct", {}) === "direct", "direct phase maps to direct")
  check(leadKind("narrate", {}) === "narrate", "narrate without reasoning maps to narrate")
  check(leadKind("narrate", { thinking: true }) === "thinking", "reasoning-delta maps to thinking")
  check(settleKind("polish") === "polish", "polish settles as polish")
  check(settleKind("record") === "record", "record settles as record")
  check(settleKind(null) === "record", "fallback settle kind is record")

  // 1. Standalone TurnStatus across all active states
  const [kind, setKind] = createSignal<TurnStatusKind>("lookup")
  const [variant, setVariant] = createSignal<"lead" | "pill">("lead")
  const [immediate, setImmediate] = createSignal(true)
  const root = document.getElementById("root")!

  const disposeStatus = render(() => <TurnStatus kind={kind()} variant={variant()} immediate={immediate()} />, root)
  flush()

  const steps: [TurnStatusKind, "lead" | "pill", boolean, string][] = [
    ["lookup", "lead", true, t("app.phaseLookup")],
    ["direct", "lead", true, t("app.phaseDirect")],
    ["narrate", "lead", false, t("app.phaseNarrate")],
    ["thinking", "lead", false, t("app.phaseThinking")],
    ["polish", "pill", false, t("app.phasePolish")],
    ["record", "pill", false, t("app.phaseRecord")],
  ]

  for (const [k, v, imm, expected] of steps) {
    setKind(k)
    setVariant(v)
    setImmediate(imm)
    flush()
    const el = root.querySelector<HTMLElement>('[role="status"].turn-status')
    check(el !== null, `status element missing for ${k}`)
    const canvas = el?.querySelector<HTMLCanvasElement>("canvas.turn-orb") ?? null
    check(canvas !== null && canvas.getAttribute("aria-hidden") === "true", `decorative orb canvas missing for ${k}`)
    const rect = canvas?.getBoundingClientRect()
    check(Boolean(rect && rect.width === 20 && rect.height === 20), `orb canvas must be 20x20 for ${k}`)
    check(el?.textContent === expected, `expected "${expected}" for ${k}, got "${el?.textContent}"`)
    check(
      v === "pill" ? Boolean(el?.classList.contains("record-pill")) : Boolean(el?.classList.contains("lead")),
      `variant class mismatch for ${k}`,
    )
  }
  disposeStatus()

  // 2. Real Draft + store.apply replay inside a reader column:
  //    (a) narrate -> narrate (truncation resume) appends prose and never enters rewrite
  const disposeDraft = render(() => {
    const d = read(draft)
    const text = read(draftText)
    const phase = read(stage)
    const err = read(error)
    const gone = read(lost)
    return (
      <div class="panel">
        <div class="scroll">
          <main>
            <Show when={d()}>
              {(dr) => <Draft d={{ ...dr(), text: text() }} phase={phase()} error={err()} lost={gone()} />}
            </Show>
          </main>
        </div>
      </div>
    )
  }, root)
  flush()

  // (a) Truncation continuation: narrate -> narrate appends instead of rewriting
  registry.set(draft, { parent: null, input: { text: "继续" } })
  registry.set(draftText, "")
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "甲" } })
  for (let i = 0; i < 40 && registry.get(draftText) !== "甲"; i++) await nextFrame()
  apply({ kind: "stage", phase: "narrate" })
  apply({ kind: "delta", part: { type: "text-delta", id: "0", text: "乙" } })
  for (let i = 0; i < 40 && registry.get(draftText) !== "甲乙"; i++) await nextFrame()
  flush()
  check(registry.get(draftText) === "甲乙", `expected resumed prose "甲乙", got "${registry.get(draftText)}"`)
  check(root.querySelector('[role="status"].turn-status') === null, "truncation resume must not show rewriting status")

  // (c) A lost stream whose reading failed too (#226): the draft stays as it was, not greyed, under the plain
  // "connection lost" line and its retry; the retry reads again (this stand-in server answers no story, so it fails
  // again) and the line comes back, the draft still held. Waiting on the retry is still: no status animating before
  // any prose, no caret after it; reading again animates as writing does.
  clear()
  registry.set(draft, { parent: null, input: { text: "断线" } })
  registry.set(draftText, "")
  registry.set(lost, true)
  flush()
  const status = () => root.querySelector('.draft [role="status"].turn-status')
  check(status() === null, "lost before any prose: no status animating above the connection-lost line")
  registry.set(lost, false)
  flush()
  check(status() !== null, "not lost: the status before the first character is back")
  clear()
  registry.set(draft, { parent: null, input: { text: "断线" } })
  registry.set(draftText, "写到一半")
  registry.set(lost, true)
  flush()
  const alert = () => root.querySelector<HTMLElement>('.draft [role="alert"]')
  const streaming = () => root.querySelector('.draft .now[aria-busy="true"]')
  check(streaming() === null, "lost: draft is no longer streaming")
  check(alert()?.textContent?.includes(t("app.connectionLost")) === true, "lost: the connection-lost line is drawn")
  check(!root.querySelector(".draft")?.classList.contains("dead"), "lost: the draft is not the failed turn's ghost")
  const retry = alert()?.querySelector<HTMLButtonElement>("button")
  check(retry?.textContent === t("common.retry"), "lost: the line carries a retry key")
  retry?.click()
  flush()
  check(registry.get(lost) === false, "retry: the line goes while the story is read again")
  check(streaming() !== null, "retry: draft resumes streaming while the story is read again")
  for (let i = 0; i < 100 && !registry.get(lost); i++) await nextFrame()
  flush()
  check(registry.get(lost) && alert() !== null, "retry failing again: the line is back")
  check(registry.get(draftText) === "写到一半", "retry failing again: the draft is held as it was")
  check(streaming() === null, "retry failing again: draft stops streaming again")

  clear()
  flush()
  check(alert() === null, "cleared: no connection-lost line")
  disposeDraft()

  // 3. Landed node footer (RecordSheet) shows matching orb + skip action symmetrically across polish and record
  const landed = timelineNode(7, null, "落地正文", "行动")
  const disposeFooter = render(() => <RecordSheet node={landed} n={1} />, root)
  registry.set(runNode, landed.id)
  for (const [phase, statusText, skipText] of [
    ["polish", t("app.phasePolish"), t("readings.skipPolish")],
    ["record", t("app.phaseRecord"), t("readings.skipRecord")],
  ] as const) {
    running(phase)
    registry.set(stage, phase)
    flush()
    const pill = root.querySelector<HTMLElement>('[role="status"].turn-status')
    const skipBtn = root.querySelector<HTMLButtonElement>("button")
    check(
      pill?.textContent === statusText,
      `landed ${phase}: expected status "${statusText}", got "${pill?.textContent}"`,
    )
    check(
      skipBtn?.textContent === skipText,
      `landed ${phase}: expected skip "${skipText}", got "${skipBtn?.textContent}"`,
    )
  }
  running(null)
  clear()
  flush()
  disposeFooter()

  // 4. Shrinkwrap: eager blocks fit synchronously (no Draft -> Section wide flash), and refit(false) skips height-only growth
  const scroller = document.createElement("div")
  scroller.className = "scroll"
  scroller.style.width = "420px"
  scroller.style.height = "400px"
  const main = document.createElement("main")
  const makeSpoke = (text: string) => {
    const spoke = document.createElement("div")
    spoke.className = "spoke"
    const said = document.createElement("div")
    said.className = "said"
    said.textContent = text
    spoke.appendChild(said)
    main.appendChild(spoke)
    return { spoke, said }
  }
  scroller.appendChild(main)
  root.appendChild(scroller)
  const sample = "这是一段会在移动端或者桌面栏里自然折成两行用来验证紧缩宽度的玩家台词内容"
  const lazy = makeSpoke(sample)
  const eager = makeSpoke(sample)
  const stopLazy = shrinkwrap(lazy.spoke)
  check(lazy.said.style.width === "", "lazy shrinkwrap defers initial fit to IntersectionObserver")
  const stopEager = shrinkwrap(eager.spoke, true)
  const initialWidth = eager.said.style.width
  check(
    initialWidth.endsWith("px") && parseFloat(initialWidth) > 0,
    `eager shrinkwrap fits synchronously: ${initialWidth}`,
  )
  await nextFrame()
  await nextFrame()
  // Height-only ResizeObserver callback (refit(false)) must not re-run fit when lane width is unchanged.
  eager.said.style.width = "123px"
  refit(false)
  check(eager.said.style.width === "123px", "refit(false) skips redundant work when column width is unchanged")
  refit(true)
  check(eager.said.style.width === initialWidth, "refit(true) still recomputes width on font/theme changes")
  stopEager()
  stopLazy()
  scroller.remove()
})
