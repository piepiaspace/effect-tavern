import { CardId, NodeId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The Inspect page over one full turn, on a desktop and on a phone (test/ui.ts runs it at both sizes): it opens on what
// the turn recorded, a line's content never moves the chain, and the phone shows one tab at a time, a tap on a line
// opening its detail and the chain keeping its place. `#look` draws the page and runs nothing.
import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { render } from "@solidjs/web"
import { flush } from "solid-js"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Asked } from "@effect-tavern/runtime/src/session.ts"
import { t } from "../src/i18n.ts"
import type { Call } from "../src/inspect.ts"
import { Inspect } from "../src/inspector.tsx"
import { card, log, packs, registry, stories, type CardView } from "../src/store.ts"
import { timelineNode } from "./fixtures.ts"
import { defects, quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const bridge = installDiagnosticsBridge()
bridge.begin()

const scene: Asked = {
  id: ProductId.make("scene"),
  label: "教堂景况",
  shape: {
    kind: "record",
    keys: [
      { key: "烛火", type: "text" },
      { key: "钟楼", type: "text" },
    ],
  },
  role: "world",
  from: "card",
}
const people: Asked = {
  id: ProductId.make("people"),
  label: "在场人物",
  shape: {
    kind: "table",
    columns: [
      { key: "姓名", type: "text" },
      { key: "态度", type: "text" },
    ],
  },
  role: "world",
  from: "card",
}
const digestOf: Asked = {
  id: ProductId.make("digest"),
  label: "编年史",
  shape: { kind: "text" },
  role: "chronicle",
  from: "night",
}
const inner: Asked = {
  id: ProductId.make("inner"),
  label: "阿列没说出口的话",
  shape: { kind: "text" },
  role: "theater",
  from: "card",
}
const next: Asked = {
  id: ProductId.make("next"),
  label: "接下来的行动",
  shape: { kind: "list" },
  role: "theater",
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
const changes = [
  {
    kind: "patch_record",
    product: "scene",
    patch: { 烛火: "四支，靠祭坛一侧全灭", 钟楼: "门虚掩" },
    prev: { 烛火: "七支", 钟楼: "锁着" },
  },
  {
    kind: "insert_entity",
    collection: "people",
    entityId: "e1",
    data: { 姓名: "守夜人 阿列", 态度: "戒备，但没有喊人" },
  },
]
const chronicle = "第三夜，玩家以还钥匙为由进入教堂。守夜人阿列没有声张。"
const read = (n: number) =>
  step(n, 900, [
    tool(
      "read_context",
      { refs: [`r${n}`] },
      {
        ok: true,
        value: [{ resourceId: `r${n}`, title: `条目 ${n}`, text: "钥匙有两把，一铜一铁。" }],
      },
    ),
  ])
const trace: Call[] = [
  call("lookup", 0, 4500, { status: "completed", value: "", trace: [0, 1, 2, 3, 4].map(read) }),
  call("narrate", 5000, 9000, "阿列笑着接过钥匙。没人来过。"),
  call("check", 14000, 1000, { fired: [], violated: [] }),
  call("narrate", 15000, 9000, "阿列把灯举高了一点，光只够照到你的手。“钥匙是两把。”"),
  call("check", 24000, 1000, { fired: ["钥匙少了一把"], violated: [] }),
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
  call(
    "record",
    25000,
    10000,
    {
      status: "completed",
      budget: { maxSteps: 8 },
      value: { changes, products: { digest: chronicle }, answers: { trust: "半信半疑" } },
      trace: [
        step(
          0,
          4000,
          [tool("patch_scene", { patch: { 钟楼: "门虚掩" } }, { ok: true, value: { changed: true } })],
          "钟楼的门在正文里已经开了。",
        ),
        step(1, 2000, [
          tool(
            "patch_people",
            { entityId: "alie", patch: { 态度: "戒备" } },
            {
              ok: false,
              code: "invalid_change",
              message: "alie: entity does not exist",
            },
          ),
        ]),
        step(2, 2000, [
          tool("insert_people", { data: { 姓名: "守夜人 阿列" } }, { ok: true, value: { entityId: "e1" } }),
          tool("discard_error", { target: "people:alie" }, { ok: true, value: { discarded: "people:alie" } }),
        ]),
        step(3, 2000, [
          tool(
            "finish_record",
            {},
            {
              ok: true,
              value: { changes, products: { digest: chronicle }, answers: { trust: "半信半疑" } },
            },
          ),
        ]),
      ],
    },
    { asks: [scene, people, digestOf] },
  ),
]
registry.set(
  log,
  L.of({ nodes: [timelineNode(1, null, "正文", "我把钥匙递过去，问他今晚有没有人来过。")], head: NodeId.make(1) }),
)
registry.set(stories, { current: StoryId.make(1), stories: [] })
registry.set(packs, [{ id: "night", name: "夜航写作包" }] as never)
// the card has since dropped every product it asked for: the page reads them off the calls
registry.set(card, {
  id: CardId.make("fixture"),
  title: "雾港教堂",
  rules: { fields: [{ path: "信任", type: "int", min: 0, max: 10, initial: 2 }], actions: [] },
  fiction: [],
  layer: { products: [] },
} as unknown as CardView)
const server = globalThis.fetch
globalThis.fetch = tracked(async (input: RequestInfo | URL) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  await new Promise((r) => setTimeout(r, 200)) // as a server's answer: one there in a few ms flashes the fallback
  if (url.endsWith("/trace")) return Response.json(trace)
  if (url.endsWith("/detail"))
    return Response.json({
      id: 1,
      checks: [],
      deliveries: [],
      fieldChanges: [{ path: "信任", was: 2, now: 3 }],
      changes,
      productChanges: [],
      events: [],
      beats: [],
      brief: { must: ["钥匙少了一把"], may: [] },
      products: {
        digest: chronicle,
        inner: "他还的是铜的那把。铁的那把不见了。",
        next: ["问他钟楼最近有谁上去过", "把铁钥匙放到桌上"],
      },
    })
  return Response.json({
    worldState: { fields: {}, world: {}, lore: {} },
    products: {},
    playerCatalog: [{ resourceId: "x", title: "铁钥匙", summary: "十年前失踪的那一把。" }],
  })
})
const failures: string[] = []
// an error thrown in an effect or a ref reaches no check: it is the console's alone
window.addEventListener("error", (e) => failures.push(`uncaught: ${e.message}`))
window.addEventListener("unhandledrejection", (e) => failures.push(`unhandled: ${String(e.reason)}`))
flush() // the writes above land first: the head reads them outside what loads, and would hold the mount with it
render(() => <Inspect id={NodeId.make(1)} />, document.getElementById("root")!)

const phone = matchMedia("(width < 64rem)").matches
const check = (ok: unknown, what: string) => ok || failures.push(`${phone ? "phone" : "desktop"}: ${what}`)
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
        `${t("common.draft")} 1`,
        `${t("common.draft")} 2`,
        "narrate",
        "check",
        "record",
        t("inspector.settle"),
        `${t("readings.patch")}教堂景况`,
        `${t("readings.patch")}在场人物invalid_change`,
        `${t("readings.insert")}在场人物discard_error`,
        "教堂景况，在场人物，编年史",
        "阿列没说出口的话",
        "接下来的行动",
        t("inspector.untold"),
      ]),
    `the chain: ${JSON.stringify(names())}`,
  )
  check(
    line(t("inspector.settle"))?.querySelector(".under")?.textContent === "1",
    "one refusal the settlement got past",
  )
  check(!line(t("inspector.settle"))?.classList.contains("bad"), "a settlement that got past a refusal is not red")
  check(line("record")?.querySelector(".cost")?.textContent === "10.0s", "calls side by side count once")
  check(document.documentElement.scrollWidth <= innerWidth, "the page does not scroll sideways")

  if (phone) {
    check(shows(".pane.pipeline") && !shows(".pane.node"), "the phone opens on the chain")
    check(
      lines().every((el) => el.getBoundingClientRect().height >= 40),
      "a line takes a finger",
    )
    // the fold key only folds
    line("lookup")!.querySelector<HTMLElement>(".tw")!.click()
    check(await until(() => line("条目 4")), "the fold key opens lookup's steps")
    check(!shows(".pane.node") && picked() === "record", "the fold key picks nothing and stays on the chain")
    const pane = $(".pane.pipeline")!
    pane.scrollTop = 120
    const was = pane.scrollTop
    check(was > 0, "the open chain is longer than the phone")
    // arrow keys read along the chain without leaving it
    $('.chain [role="treeitem"][tabindex="0"]')!.focus()
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    check(await until(() => picked() === "条目 0"), `an arrow key picks the line under the fold key's, not ${picked()}`)
    check(!shows(".pane.node"), "an arrow key stays on the chain")
    pane.scrollTop = was
    line(t("inspector.settle"))!.click()
    check(await until(() => shows(".pane.node")), "a tap on a line opens its detail")
    check(!shows(".pane.pipeline") && !shows(".search"), "the detail has the phone to itself")
    check(document.documentElement.scrollWidth <= innerWidth, "the detail does not scroll the page sideways")
    toPane(t("inspector.pipeline"))
    check(await until(() => shows(".pane.pipeline")), "the tab goes back to the chain")
    check(Math.abs(pane.scrollTop - was) <= 1, `the chain keeps its place: ${was}, then ${pane.scrollTop}`)
    check(picked() === t("inspector.settle") && line("条目 4"), "the pick and the open branches stay")
    toPane(t("inspector.detail"))
    await until(() => shows(".pane.node"))
  } else {
    check(shows(".pane.pipeline") && shows(".pane.node") && !shows(".panes"), "the desktop shows both, and no tabs")
    for (const text of [
      "七支",
      "四支，靠祭坛一侧全灭",
      "守夜人 阿列",
      "半信半疑",
      chronicle,
      "铁的那把不见了",
      "把铁钥匙放到桌上",
    ])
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

  // a step: its own thinking, input and answer, and no request
  line(`${t("readings.patch")}教堂景况`)?.click()
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
    line(`${t("readings.patch")}教堂景况`)!.click()
  }
  check(await until(() => body().includes("钟楼的门在正文里已经开了。")), "a step shows its thinking")
  check(tabs().join() === [t("inspector.result"), t("inspector.json")].join(), `a step's views: ${tabs().join()}`)
  if (phone) {
    toPane(t("inspector.pipeline"))
    await until(() => shows(".pane.pipeline"))
  }
  line(`${t("readings.patch")}在场人物`)!.click()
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
    await until(() => picked()?.includes("invalid_change") && $(".dscroll mark")),
    `a query opens the line it is in, not ${picked()}`,
  )
  check(line(t("inspector.settle"))?.querySelector(".hits")?.textContent === "1", "a line sums the matches under it")
  failures.push(...new Set(defects(bridge.end().diagnostics).map((d) => `${d.message} at ${d.loc}`)))
}
if (location.hash !== "#look")
  void run()
    .catch((e) => failures.push(e instanceof Error ? (e.stack ?? e.message) : String(e)))
    .then(() => server("/result", { method: "POST", body: JSON.stringify({ failures, snapshot: [] }) }))
