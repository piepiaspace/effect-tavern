import { CardId, NodeId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The Inspect page over one full turn, on a desktop and on a phone (test/ui.ts runs it at both sizes): it opens on what
// the turn recorded, a line's content never moves the chain, and the phone shows one tab at a time, a tap on a line
// opening its detail and the chain keeping its place. `#look` draws the page and runs nothing.
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Asked } from "@effect-tavern/runtime/src/session.ts"
import { t } from "../src/i18n.ts"
import type { Call } from "../src/inspect.ts"
import { Confirm } from "../src/controls.tsx"
import { Inspect } from "../src/inspector.tsx"
import { card, log, packs, registry, stories, type CardView } from "../src/store.ts"
import { timelineNode } from "./fixtures.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const phone = matchMedia("(width < 64rem)").matches
const fixture = createBrowserFixture({ prefix: phone ? "phone" : "desktop" })
const { failures, check } = fixture

const inner: Asked = {
  id: ProductId.make("inner"),
  label: "阿列没说出口的话",
  from: "card",
}
const next: Asked = {
  id: ProductId.make("next"),
  label: "接下来的行动",
  schema: { type: "array", items: { type: "string" } },
  surface: "composer",
  from: "night",
}
const usage = (input: number, output: number, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0 })
const msgs: Call["msgs"] = [
  { role: "system", content: "你负责在一轮结束后结算世界状态。" },
  { role: "user", content: "阿列把灯举高了一点，光只够照到你的手。".repeat(60) },
]
const call = (phase: Call["phase"], at: number, ms: number, out: unknown, extra: Partial<Call> = {}): Call => ({
  kind: "call",
  phase,
  msgs,
  out,
  usage: usage(6000, 480, 4096),
  at,
  ms,
  model: "fixture-model",
  ...extra,
})
const tool = (name: string, input: unknown, result: unknown) => ({
  toolCallId: `${name}-${JSON.stringify(input).length}`,
  name,
  input,
  result,
  replayed: false,
  ms: 1,
})
const step = (index: number, ms: number, calls: unknown[], thought = "") => ({
  index,
  messages: [],
  calls,
  ms,
  usage: usage(6000 + index * 500, 300),
  response: [{ role: "assistant", content: thought ? [{ type: "reasoning", text: thought }] : [] }],
})
const beforeState = { 信任: 2, 烛火: "七支", 钟楼: "锁着" }
const afterState = { 信任: 3, 烛火: "四支，靠祭坛一侧全灭", 钟楼: "门虚掩" }
const patches = [
  { op: "replace", path: "/信任", value: 3 },
  { op: "replace", path: "/烛火", value: "四支，靠祭坛一侧全灭" },
  { op: "replace", path: "/钟楼", value: "门虚掩" },
]
const inspectStep = (n: number, thought = "") =>
  step(
    n,
    900,
    [
      tool(
        "run_code",
        { code: `return { kind: "inspect", value: { entry: "r${n}" } }` },
        {
          ok: true,
          value: {
            kind: "inspect",
            value: { resourceId: `r${n}`, title: `条目 ${n}`, text: "钥匙有两把，一铜一铁。" },
            sandbox: {
              calls: Array.from({ length: n + 1 }, () => ({ name: "lore.read", status: "ok", ms: 2 })),
              console: [],
            },
          },
        },
      ),
    ],
    thought,
  )
const refusedStep = step(1, 900, [
  tool(
    "run_code",
    { code: 'return { kind: "commit", value: { deliver: ["alie"] } }' },
    {
      ok: false,
      code: "invalid_commit",
      message: "alie: entity does not exist",
      detail: { calls: [], console: [] },
    },
  ),
])
const trace: Call[] = [
  call("lookup", 0, 4500, {
    status: "completed",
    value: { kind: "commit", value: { deliver: ["r0"] } },
    trace: [
      inspectStep(0, "钟楼的门在正文里已经开了。"),
      refusedStep,
      inspectStep(2),
      inspectStep(3),
      inspectStep(4),
      inspectStep(5),
      inspectStep(6),
      inspectStep(7),
      inspectStep(8),
      inspectStep(9),
    ],
  }),
  call("narrate", 15000, 9000, "阿列把灯举高了一点，光只够照到你的手。“钥匙是两把。”"),
  // filed as they ended: the theaters before the settlement they started beside
  call(
    "record",
    25001,
    4000,
    { next: ["问他钟楼最近有谁上去过", "把铁钥匙放到桌上"] },
    {
      product: "next",
      asks: [next],
      mode: "auto",
    },
  ),
  call(
    "record",
    25000,
    5000,
    { inner: "他还的是铜的那把。铁的那把不见了。" },
    {
      product: "inner",
      asks: [inner],
      mode: "demand",
    },
  ),
  call("record", 25000, 10000, { state: afterState, events: ["钟楼门开"] }),
  call("direct", 25002, 1200, { notes: [], handoff: "雾已落满钟楼阶梯，众人退回门廊。" }, { task: "dream" }),
]
registry.set(
  log,
  L.of({ nodes: [timelineNode(1, null, "正文", "我把钥匙递过去，问他今晚有没有人来过。")], head: NodeId.make(1) }),
)
const listing = (id: number, updated = 1, preparing?: NodeId, dreaming?: NodeId) => ({
  current: StoryId.make(id),
  stories: [1, 2].map((key) => ({
    id: StoryId.make(key),
    card: CardId.make("fixture"),
    updated: key === id ? updated : 1,
    preparing: key === id ? preparing : undefined,
    dreaming: key === id ? dreaming : undefined,
    title: null,
    starred: false,
    pack: null,
    persona: null,
    turns: 1,
    last: null,
    busy: null,
  })),
})
registry.set(stories, listing(1))
registry.set(packs, [{ id: "night", name: "夜航写作包" }] as never)
// the card has since dropped every theater it asked for: the page reads them off the calls
registry.set(card, {
  id: CardId.make("fixture"),
  title: "雾港教堂",
  state: {
    schema: {
      type: "object",
      properties: {
        信任: { type: "integer", minimum: 0, maximum: 10 },
        烛火: { type: "string" },
        钟楼: { type: "string" },
      },
    },
    initial: beforeState,
  },
  fiction: [],
  layer: { theaters: [] },
} as unknown as CardView)
const books = new Map([
  [1, { nextDirection: "追问为什么钟楼锁着。" }],
  [2, { nextDirection: "等待渡船。" }],
])
const kept = new Map([
  ["阿列/钥匙", { summary: "铜钥匙已归还", body: "他还的是铜的那把，铁的不见了。", before: "他手里有两把钥匙。" }],
  ["阿列/灯", { summary: "灯油将尽", body: "灯只够再烧一夜。" }],
  ["渡口", { summary: "船停了", body: "雾散之前没有船。" }],
])
const noteWriteStories: number[] = []
let freshTurns = 2
let dreams = 0
let dreamingNode: NodeId | undefined
let detailReads = 0
let traceReads = 0
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  await new Promise((r) => setTimeout(r, 200)) // as a server's answer: one there in a few ms flashes the fallback
  const story = Number(new Headers(init?.headers).get("x-tavern-story"))
  if (url.endsWith("/api") && init?.method === "POST") {
    if (typeof init.body !== "string") throw Error("expected a JSON body")
    const write = JSON.parse(init.body)
    if (write.node !== 1) throw Error("unexpected node")
    if (write.kind === "setNotebook") books.set(story, write.notebook)
    else if (write.kind === "setNote") {
      noteWriteStories.push(story)
      kept.set(write.key, { summary: write.summary, body: write.body })
    } else if (write.kind === "forgetNote") kept.delete(write.key)
    else throw Error("unexpected action")
    const event = { kind: "change", head: 1, node: registry.get(log).nodes.get(NodeId.make(1)) }
    return new Response(`data: ${JSON.stringify(event)}\n\nevent: end\n\n`)
  }
  if (url.endsWith("/nodes/1/dream") && init?.method === "POST") {
    dreams++
    dreamingNode = NodeId.make(1)
    return Response.json({ dreaming: 1 })
  }
  if (url.includes("/nodes/1/note?")) {
    const key = new URL(url, location.href).searchParams.get("key")!
    const { body, before } = { before: undefined, ...kept.get(key)! }
    return Response.json({ key, body, before })
  }
  if (url.endsWith("/stories")) {
    const current = registry.get(stories)
    return Response.json(
      dreamingNode === undefined ? current : listing(Number(current?.current ?? 1), 1, undefined, dreamingNode),
    )
  }
  if (url.endsWith("/trace")) {
    traceReads++
    return Response.json(trace)
  }
  if (url.endsWith("/detail")) {
    detailReads++
    return Response.json({
      id: 1,
      notebook: books.get(story),
      notes: [...kept].map(([key, { summary }]) => ({ key, summary, turnRefs: [1] })),
      freshTurns,
      direction: "看守人不肯走开。",
      deliveries: [],
      patches,
      beforeState,
      afterState,
      events: ["钟楼门开"],
      theaters: {
        inner: "他还的是铜的那把。铁的那把不见了。",
        next: ["问他钟楼最近有谁上去过", "把铁钥匙放到桌上"],
      },
    })
  }
  return Response.json({
    state: afterState,
    derived: {},
    playerCatalog: [{ resourceId: "x", title: "铁钥匙", summary: "十年前失踪的那一把。" }],
  })
})
// an error thrown in an effect or a ref reaches no check: it is the console's alone
window.addEventListener("error", (e) => failures.push(`uncaught: ${e.message}`))
window.addEventListener("unhandledrejection", (e) => failures.push(`unhandled: ${String(e.reason)}`))
flush() // the writes above land first: the head reads them outside what loads, and would hold the mount with it
render(
  () => (
    <>
      <Inspect id={NodeId.make(1)} />
      <Confirm />
    </>
  ),
  document.getElementById("root")!,
)

const $ = <E extends HTMLElement>(sel: string) => document.querySelector<E>(sel)
const lines = () => [...document.querySelectorAll<HTMLElement>(".trace .ln")].filter((el) => el.offsetParent)
const names = () => lines().map((el) => el.querySelector(".nm")!.textContent.trim())
const line = (name: string) => lines().find((el) => el.querySelector(".nm")!.textContent.trim().startsWith(name))
const picked = () => $(".trace .ln[data-selected] .nm")?.textContent?.trim()
const body = () => $(".trace .dscroll")?.textContent ?? ""
const tabs = () => [...document.querySelectorAll('.trace .dtabs [role="tab"]')].map((el) => el.textContent)
const shows = (sel: string) => !!$(sel)?.offsetParent
const toPane = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".trace .panes .seg-pill-item")]
    .find((el) => el.textContent === name)!
    .click()

const run = async () => {
  check(await until(() => picked() === "record"), `opens on the record, not ${picked()}`)
  await quiet()
  check(
    JSON.stringify(names()) ===
      JSON.stringify([
        t("inspector.input"),
        "lookup",
        "narrate",
        "record",
        t("inspector.settle"),
        "阿列没说出口的话",
        "接下来的行动",
        `direct${t("inspector.dream")}`,
        t("inspector.untold"),
        t("notebook.title"),
        t("notes.title"),
      ]),
    `the chain: ${JSON.stringify(names())}`,
  )
  check(line("lookup")?.querySelector(".under")?.textContent === "1", "one refusal the lookup got past")
  check(!line("lookup")?.classList.contains("bad"), "a lookup that got past a refusal is not red")
  check(line("record")?.querySelector(".cost")?.textContent === "10.0s", "calls side by side count once")
  check(document.documentElement.scrollWidth <= innerWidth, "the page does not scroll sideways")
  if (phone) check(shows(".pane.pipeline") && !shows(".pane.node"), "the phone opens on the chain")
  const detailPane = () => $(".pane.node")
  const notebookDialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
  const notebookSaveBtn = () =>
    [...(notebookDialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (b) => b.textContent?.trim() === t("common.save"),
    )
  const notebookEditBtn = () =>
    [...(detailPane()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) =>
      b.textContent?.includes(t("notebook.edit")),
    )
  const named = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  const key = "阿列/钥匙"
  line(t("notes.title"))!.click()
  check(
    await until(() => body().includes("铜钥匙已归还") && body().includes("船停了")),
    "the notes in force are listed",
  )
  check(!body().includes("他还的是铜的那把，铁的不见了。"), "a note is closed until it is opened")
  named(key)?.click()
  check(await until(() => body().includes("他还的是铜的那把，铁的不见了。")), "a row opens on the note in full")
  check(named(t("notes.fromTurn", { key, n: 1 })), "a note names the turn it was learned from")
  named(t("notes.beforeOf", { key }))?.click()
  check(await until(() => body().includes("他手里有两把钥匙。")), "a note shows what it replaced")
  await until(() => named(t("notes.editNamed", { key }))?.disabled === false)
  named(t("notes.editNamed", { key }))?.click()
  await until(() => notebookDialog()?.querySelector("textarea"))
  check(notebookDialog()?.classList.contains("full"), "editing a note opens a full modal")
  const noteBox = notebookDialog()?.querySelector<HTMLTextAreaElement>("textarea")
  check(noteBox?.value === kept.get(key)!.body, "rewriting starts with the stored note")
  if (noteBox) {
    noteBox.value = "铁的那把在他靴子里。"
    noteBox.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  notebookSaveBtn()?.click()
  check(
    await until(() => body().includes("铁的那把在他靴子里。") && !notebookDialog()?.querySelector("textarea")),
    "a rewritten note lands and the open row shows it",
  )
  named(t("notes.archiveNamed", { key: "渡口" }))?.click()
  check(!notebookDialog(), "a closed row offers no actions")
  named("渡口")?.click()
  await until(() => named(t("notes.archiveNamed", { key: "渡口" }))?.disabled === false)
  named(t("notes.archiveNamed", { key: "渡口" }))?.click()
  await until(() => $("[data-agent-confirm]"))
  $("[data-agent-confirm]")?.click()
  check(await until(() => !body().includes("船停了") && !kept.has("渡口")), "an archived note leaves the list")
  const keepBtn = (word: string) =>
    [...(detailPane()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find((b) => b.textContent?.trim() === word)
  keepBtn(t("notes.keep"))?.click()
  check(await until(() => dreams === 1 && keepBtn(t("notes.keeping"))?.disabled), "organizing shows while it runs")
  await quiet()
  kept.set("钟楼", { summary: "门锁着", body: "钥匙孔里有新的划痕。" })
  freshTurns = 0
  dreamingNode = undefined
  registry.set(stories, listing(1))
  check(await until(() => body().includes("门锁着")), "the notes it wrote arrive when it ends")
  check(await until(() => keepBtn(t("notes.keep"))?.disabled), "with no turn since, there is nothing to organize")
  await quiet()
  named(t("notes.add"))?.click()
  await until(() => notebookDialog()?.querySelector("textarea"))
  const addKey = notebookDialog()?.querySelector<HTMLInputElement>(`input[aria-label="${t("notes.key")}"]`)
  const addSummary = notebookDialog()?.querySelector<HTMLInputElement>(`input[aria-label="${t("notes.summary")}"]`)
  const addBody = notebookDialog()?.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("notes.body")}"]`)
  if (addKey && addSummary && addBody) {
    addKey.value = "钟楼/石阶"
    addKey.dispatchEvent(new InputEvent("input", { bubbles: true }))
    addSummary.value = "湿滑"
    addSummary.dispatchEvent(new InputEvent("input", { bubbles: true }))
    addBody.value = "青苔盖住了半级石阶。"
    addBody.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  const writesBefore = noteWriteStories.length
  notebookSaveBtn()?.click()
  registry.set(stories, listing(2))
  await quiet()
  check(
    noteWriteStories.length === writesBefore + 1 && noteWriteStories.at(-1) === 1,
    "a delayed note save targets the story it began on",
  )
  check(!notebookDialog()?.querySelector("textarea"), "switching stories closes an open note editor")
  registry.set(stories, listing(1))
  await quiet()
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  line(`direct${t("inspector.dream")}`)!.click()
  check(
    await until(() => body().includes(t("notes.handoff")) && body().includes("雾已落满钟楼阶梯，众人退回门廊。")),
    "a prewarm dream call renders its prose handoff instead of None",
  )
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  const loadedReads = detailReads
  line(t("notebook.title"))!.click()
  check(
    await until(() => detailPane()?.textContent?.includes(books.get(1)!.nextDirection)),
    "the completed director note is readable",
  )
  check(await until(() => notebookEditBtn()?.disabled === false), "the note is loaded before editing")
  check(detailReads === loadedReads, "opening the Inspector notebook reuses its loaded detail")
  const priorTraceReads = traceReads
  books.set(1, { nextDirection: "抬眼看钟。" })
  registry.set(stories, listing(1, 2))
  check(
    await until(() => detailPane()?.textContent?.includes("抬眼看钟。") && traceReads > priorTraceReads),
    "a completed background write refreshes detail and trace even if preparing was never observed",
  )
  registry.set(stories, listing(1, 2, NodeId.make(1)))
  await quiet()
  books.set(1, { nextDirection: "等待钟楼落锁。" })
  registry.set(stories, listing(1, 2))
  check(
    await until(() => detailPane()?.textContent?.includes("等待钟楼落锁。")),
    "observed background completion refreshes the open notebook",
  )
  notebookEditBtn()?.click()
  await until(() => notebookDialog()?.querySelector("textarea"))
  check(notebookDialog()?.classList.contains("full"), "editing a notebook opens a full modal")
  const box = notebookDialog()?.querySelector<HTMLTextAreaElement>("textarea")
  check(box?.value === books.get(1)!.nextDirection, "editing starts with the stored note")
  if (box) {
    box.value = "让钟声打断问话。"
    box.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  const priorLog = registry.get(log)
  notebookSaveBtn()?.click()
  check(
    await until(
      () =>
        registry.get(log) !== priorLog &&
        books.get(1)!.nextDirection === "让钟声打断问话。" &&
        !notebookDialog()?.querySelector("textarea"),
    ),
    `an explicit node notebook replacement lands (stored: ${books.get(1)!.nextDirection}, editor: ${!!notebookDialog()?.querySelector("textarea")})`,
  )
  notebookEditBtn()?.click()
  await until(() => notebookDialog()?.querySelector("textarea"))
  const beforeCheckout = registry.get(log)
  notebookSaveBtn()?.click()
  registry.set(log, L.apply(beforeCheckout, { head: null }))
  await quiet()
  check(registry.get(log).head === null, "a notebook save cannot undo a later checkout in the same story")
  registry.set(log, beforeCheckout)
  await quiet()
  notebookEditBtn()?.click()
  await until(() => notebookDialog()?.querySelector("textarea"))
  const oldStoryLog = registry.get(log)
  notebookSaveBtn()?.click()
  registry.set(stories, listing(2))
  await quiet()
  check(registry.get(log) === oldStoryLog, "a delayed save on the previous story cannot amend the current story")
  check(!notebookDialog()?.querySelector("textarea"), "a same-numbered node in another story drops the previous editor")
  check(
    await until(() => detailPane()?.textContent?.includes(books.get(2)!.nextDirection)),
    "the notebook reads the selected story",
  )
  registry.set(stories, { current: StoryId.make(1), stories: [] })
  await quiet()
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  line("record")?.click()
  await quiet()
  if (!line(t("inspector.settle"))) {
    line("record")?.click()
    await quiet()
  }

  if (phone) {
    check(
      lines().every((el) => el.getBoundingClientRect().height >= 40),
      "a line takes a finger",
    )
    const stepLabel = (n: number) => `${t("inspector.codeInspect")}×${n + 1}`
    // the fold key only folds
    line("lookup")!.querySelector<HTMLElement>(".tw")!.click()
    check(await until(() => line(stepLabel(4))), "the fold key opens lookup's steps")
    check(!shows(".pane.node") && picked() === "record", "the fold key picks nothing and stays on the chain")
    const pane = $(".pane.pipeline")!
    pane.scrollTop = 120
    const was = pane.scrollTop
    check(was > 0, "the open chain is longer than the phone")
    // arrow keys read along the chain without leaving it
    $('.chain [role="treeitem"][tabindex="0"]')!.focus()
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    check(
      await until(() => picked() === stepLabel(0)),
      `an arrow key picks the line under the fold key's, not ${picked()}`,
    )
    check(!shows(".pane.node"), "an arrow key stays on the chain")
    pane.scrollTop = was
    line(t("inspector.settle"))!.click()
    check(await until(() => shows(".pane.node")), "a tap on a line opens its detail")
    check(!shows(".pane.pipeline") && !shows(".search"), "the detail has the phone to itself")
    check(document.documentElement.scrollWidth <= innerWidth, "the detail does not scroll the page sideways")
    toPane(t("inspector.pipeline"))
    check(await until(() => shows(".pane.pipeline")), "the tab goes back to the chain")
    check(Math.abs(pane.scrollTop - was) <= 1, `the chain keeps its place: ${was}, then ${pane.scrollTop}`)
    check(picked() === t("inspector.settle") && line(stepLabel(4)), "the pick and the open branches stay")
    toPane(t("inspector.detail"))
    await until(() => shows(".pane.node"))
  } else {
    check(shows(".pane.pipeline") && shows(".pane.node") && !shows(".panes"), "the desktop shows both, and no tabs")
    for (const text of ["七支", "四支，靠祭坛一侧全灭", "钟楼门开", "铁的那把不见了", "把铁钥匙放到桌上"])
      check(body().includes(text), `the record shows ${text}`)
    check(body().includes("夜航写作包"), "a product names the pack it is from")
    check($(".dscroll .meter"), "a field is drawn as the Record draws it")
    check(tabs().length === 0, "a lone view has no tabs")
    const places = () =>
      lines()
        .map((el) => Math.round(el.getBoundingClientRect().top))
        .join()
    const before = places()
    line(t("inspector.settle"))!.click()
    check(
      await until(() => picked() === t("inspector.settle") && tabs().length === 3),
      `a call's views: ${tabs().join()}`,
    )
    ;[...document.querySelectorAll<HTMLElement>('.dtabs [role="tab"]')][1].click()
    check(await until(() => body().includes("你负责在一轮结束后结算世界状态")), "the prompt is the request")
    check(places() === before, "no line moves as the detail changes")
  }

  // a step: clicking anywhere on a branch row capsule toggles expand and collapse
  const firstStep = `${t("inspector.codeInspect")}×1`
  if (!phone) {
    line("lookup")!.click()
    check(await until(() => line(firstStep)), "clicking a collapsed branch row expands it")
    line("lookup")!.click()
    check(await until(() => !line(firstStep)), "clicking an expanded branch row collapses it")
    line("lookup")!.click()
    await until(() => line(firstStep))
  } else {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  line(firstStep)!.click()
  check(await until(() => body().includes("钟楼的门在正文里已经开了。")), "a step shows its thinking")
  check(tabs().join() === [t("inspector.result"), t("inspector.json")].join(), `a step's views: ${tabs().join()}`)
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  line("run_code")!.click()
  check(await until(() => body().includes("alie: entity does not exist")), "a refused call shows why")
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  line("阿列没说出口的话")!.click()
  check(await until(() => $(".dhead")?.textContent?.includes(t("packs.onDemand"))), "a product asked for says so")

  // a query opens the first line that has it, its branch too, and marks it
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  const search = $<HTMLInputElement>(".trace .search input")!
  search.value = "alie: entity"
  search.dispatchEvent(new InputEvent("input", { bubbles: true }))
  flush()
  check(
    await until(() => picked()?.includes("invalid_commit") && $(".dscroll mark")),
    `a query opens the line it is in, not ${picked()}`,
  )
  check(line("lookup")?.querySelector(".hits")?.textContent === "1", "a line sums the matches under it")
}
if (location.hash !== "#look") fixture.run(run)
