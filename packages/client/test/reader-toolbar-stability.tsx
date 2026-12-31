// Verifies that turn toolbars stay mounted across working and covered toggles (0 childList DOM mutations in historical
// .actions footers), keyboard focus is blocked while busy or covered, open menus dismiss on busy/covered, and measures
// 200-turn transition latency around microtask flush and layout.
import { CardId, NodeId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { DEFAULT_FROZEN_PLAN } from "@effect-tavern/runtime/src/plan.ts"
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import { App } from "../src/App.tsx"
import { registry } from "../src/atom.ts"
import { card } from "../src/card-view.ts"
import { t } from "../src/i18n.ts"
import { cards, locals, packs, stories } from "../src/library.ts"
import { close as closePage, open as openPage, pageCode } from "../src/pages.ts"
import { reading } from "../src/reading.ts"
import { page, tabs } from "../src/tab-state.ts"
import { log, openStreams } from "../src/turn-state.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { makeStoryRow, servedCard, timelineNode } from "./fixtures.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const FERRY = CardId.make("ferry")
const asset: Card = {
  id: FERRY,
  title: "渡口",
  fiction: [],
  greetings: [],
  guard: [],
  lore: [],
  state: {
    schema: { type: "object", properties: { hp: { type: "integer", title: "体力", minimum: 0, maximum: 10 } } },
    initial: { hp: 5 },
  },
  theaters: [{ id: ProductId.make("aside"), label: "旁白", text: "A side scene." }],
}

const plan = {
  ...DEFAULT_FROZEN_PLAN,
  polish: "off",
  record: "agent",
} as const

const makeNodes = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    ...timelineNode(i + 1, i === 0 ? null : i, `第 ${i + 1} 段，船行江上。`, `继续 ${i + 1}`),
    plan,
    take: "polished" as const,
    stages: { record: { status: "committed" as const } },
  }))

const story: StoryRow = makeStoryRow({
  id: StoryId.make(20),
  card: FERRY,
  title: "长夜",
  updated: 0,
  turns: 100,
})
const played = () => servedCard(asset, { persisted: true })
const listing = () => ({ current: story.id, stories: [story] })
const initialNodes = makeNodes(100)
const timeline = { nodes: initialNodes, head: NodeId.make(100) }

registry.set(stories, listing())
registry.set(cards, [played()])
registry.set(locals, {})
registry.set(packs, [])
registry.set(card, played())
registry.set(log, L.of(timeline) as never)
registry.set(tabs, {
  list: [{ chat: null, id: 1, story: story.id, card: FERRY, page: "reader", under: [] }],
  active: 1,
})

globalThis.fetch = tracked(async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const path = url.replace(/^.*\/api/, "")
  if (path === "/card") return Response.json(played())
  if (path === "/cards/ferry") return Response.json(played())
  if (path === "/cards") return Response.json([played()])
  if (path === "/packs") return Response.json([])
  if (path === "/locals") return Response.json({})
  if (path.startsWith("/stories")) return Response.json(listing())
  if (path === "/nodes") return Response.json(timeline)
  if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})

const countHistoricalFooterMutations = (records: readonly MutationRecord[], headSection: Element): number => {
  let count = 0
  for (const r of records) {
    if (r.type !== "childList") continue
    const target = r.target instanceof Element ? r.target : r.target.parentElement
    const footer = target?.closest("footer.actions")
    if (!footer) continue
    const sec = footer.closest("section")
    if (sec && sec === headSection) continue
    count += r.addedNodes.length + r.removedNodes.length
  }
  return count
}

let benchSummary = ""

const run = async () => {
  await pageCode.ready()
  render(() => <App />, document.getElementById("root")!)
  await reading.activate(story.id)
  await until(() => document.querySelectorAll(".panel main > section").length === 100)
  await quiet()

  const main = document.querySelector<HTMLElement>(".panel main")!
  const panel = document.querySelector<HTMLElement>(".panel")!
  const sections = [...main.querySelectorAll<HTMLElement>(":scope > section")]
  const headSection = sections.at(-1)!
  check(sections.length === 100, `expected 100 sections, got ${sections.length}`)

  // 1. MutationObserver during working toggle (100 turns)
  const workingRecords: MutationRecord[] = []
  const workingObserver = new MutationObserver((list) => workingRecords.push(...list))
  workingObserver.observe(main, { childList: true, subtree: true })

  registry.set(openStreams, 1)
  flush()
  await quiet()
  const histActs = sections[10].querySelector<HTMLElement>("footer.actions .acts")
  check(Boolean(histActs), "historical .acts stays mounted while working")
  if (histActs) {
    const histActsStyle = getComputedStyle(histActs)
    check(main.dataset["busy"] === "true", "main sets data-busy='true' while working")
    check(histActsStyle.visibility === "hidden", `acts hidden while busy (got ${histActsStyle.visibility})`)
    check(
      histActsStyle.pointerEvents === "none",
      `acts blocks pointer events while busy (got ${histActsStyle.pointerEvents})`,
    )
    check(histActs.inert === true, "acts is inert while working")

    // Keyboard focus check while working is true
    const swipeBtn = histActs.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.swipe")}"]`)!
    const editBtn = histActs.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.edit")}"]`)!
    const stageBtn = histActs.querySelector<HTMLButtonElement>(
      `button[aria-label="${t("readings.stagesOf", { n: 11 })}"]`,
    )!
    swipeBtn.focus()
    check(!histActs.contains(document.activeElement), "Swipe button cannot receive focus while working")
    editBtn.focus()
    check(!histActs.contains(document.activeElement), "Edit button cannot receive focus while working")
    stageBtn.focus()
    check(!histActs.contains(document.activeElement), "StageMenu trigger cannot receive focus while working")
  }

  registry.set(openStreams, 0)
  flush()
  await quiet()
  workingRecords.push(...workingObserver.takeRecords())
  workingObserver.disconnect()
  const workingMutations = countHistoricalFooterMutations(workingRecords, headSection)
  check(
    workingMutations === 0,
    `working toggle must produce 0 historical footer DOM mutations (got ${workingMutations})`,
  )
  check(main.dataset["busy"] === undefined, "main clears data-busy when idle")
  const idleHistActs = sections[10].querySelector<HTMLElement>("footer.actions .acts")
  check(Boolean(idleHistActs && idleHistActs.inert === false), "acts is interactive again when idle")

  // 2. MutationObserver during covered toggle (100 turns)
  const coveredRecords: MutationRecord[] = []
  const coveredObserver = new MutationObserver((list) => coveredRecords.push(...list))
  coveredObserver.observe(main, { childList: true, subtree: true })

  openPage("timeline")
  await until(() => registry.get(page) === "timeline")
  await quiet()
  check(panel.dataset["covered"] === "true" && panel.inert === true, "panel is covered and inert under Timeline")

  // Keyboard focus check while covered is true
  const idleSwipeBtn = idleHistActs?.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.swipe")}"]`)
  idleSwipeBtn?.focus()
  check(!panel.contains(document.activeElement), "toolbar buttons cannot receive focus while covered")

  closePage()
  await until(() => registry.get(page) === "reader")
  await quiet()
  coveredRecords.push(...coveredObserver.takeRecords())
  coveredObserver.disconnect()
  const coveredMutations = countHistoricalFooterMutations(coveredRecords, headSection)
  check(
    coveredMutations === 0,
    `covered toggle must produce 0 historical footer DOM mutations (got ${coveredMutations})`,
  )

  // 3. Open @ui-sdk/solid/menu popup dismissal on busy and covered
  const headStageTrigger = () =>
    headSection.querySelector<HTMLButtonElement>(
      `footer.actions button[aria-label="${t("readings.stagesOf", { n: 100 })}"]`,
    )
  headStageTrigger()!.click()
  await until(() => headStageTrigger()?.getAttribute("aria-expanded") === "true")
  check(headStageTrigger()?.getAttribute("aria-expanded") === "true", "StageMenu opens when idle and uncovered")

  registry.set(openStreams, 1)
  flush()
  await until(() => headStageTrigger()?.getAttribute("aria-expanded") !== "true")
  check(headStageTrigger()?.getAttribute("aria-expanded") === "false", "StageMenu dismisses when working becomes true")

  registry.set(openStreams, 0)
  flush()
  await quiet()
  headStageTrigger()!.click()
  await until(() => headStageTrigger()?.getAttribute("aria-expanded") === "true")
  check(headStageTrigger()?.getAttribute("aria-expanded") === "true", "StageMenu reopens when idle")

  openPage("timeline")
  await until(() => registry.get(page) === "timeline")
  await until(() => headStageTrigger()?.getAttribute("aria-expanded") !== "true")
  check(headStageTrigger()?.getAttribute("aria-expanded") === "false", "StageMenu dismisses when covered becomes true")
  closePage()
  await until(() => registry.get(page) === "reader")
  await quiet()

  // 4. 200-turn transition latency benchmark
  const nodes200 = makeNodes(200)
  registry.set(log, L.of({ nodes: nodes200, head: NodeId.make(200) }) as never)
  flush()
  await until(() => main.querySelectorAll(":scope > section").length === 200)
  await quiet()
  const head200 = main.querySelectorAll(":scope > section")[199]

  const measureWorking = () => {
    const recs: MutationRecord[] = []
    const obs = new MutationObserver((l) => recs.push(...l))
    obs.observe(main, { childList: true, subtree: true })
    const t0 = performance.now()
    registry.set(openStreams, 1)
    flush()
    void main.getBoundingClientRect()
    registry.set(openStreams, 0)
    flush()
    void main.getBoundingClientRect()
    const dt = performance.now() - t0
    recs.push(...obs.takeRecords())
    obs.disconnect()
    return { dt, mutations: countHistoricalFooterMutations(recs, head200) }
  }
  const measureCovered = () => {
    const recs: MutationRecord[] = []
    const obs = new MutationObserver((l) => recs.push(...l))
    obs.observe(main, { childList: true, subtree: true })
    const t0 = performance.now()
    openPage("timeline")
    flush()
    void main.getBoundingClientRect()
    closePage()
    flush()
    void main.getBoundingClientRect()
    const dt = performance.now() - t0
    recs.push(...obs.takeRecords())
    obs.disconnect()
    return { dt, mutations: countHistoricalFooterMutations(recs, head200) }
  }

  let workMs = 0
  let workMut = 0
  let covMs = 0
  let covMut = 0
  const rounds = 5
  for (let r = 0; r < rounds; r++) {
    const w = measureWorking()
    workMs += w.dt
    workMut += w.mutations
    const c = measureCovered()
    covMs += c.dt
    covMut += c.mutations
  }
  benchSummary = `200 turns: working=${(workMs / rounds).toFixed(2)}ms (mut=${workMut / rounds}), covered=${(covMs / rounds).toFixed(2)}ms (mut=${covMut / rounds})`
}

fixture.run(run, { snapshot: () => [benchSummary] })
