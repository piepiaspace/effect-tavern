import { CardId, HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
// The settings page's 默认模型 section in a real browser (test/ui.ts): per-stage routing includes `author` (制卡 / Author),
// sends `PUT /routing` with `stages.author`, clears it on 跟随主模型, and marks a stale author model.
import { render } from "@solidjs/web"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { chooseLocale, t } from "../src/i18n.ts"
import { parseHatFile, serializeHat } from "../src/hat-file.ts"
import { Settings } from "../src/settings.tsx"
import { openSettings, pickedAtom } from "../src/settings-navigation.ts"
import { activeOf, page, tabs } from "../src/tab-state.ts"
import { cards, hats, providers, routing } from "../src/library.ts"
import { registry } from "../src/atom.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { buildPreviewRequest, getPromptTreeMemory } from "../src/prompt-tree-state.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { quiet, tracked, until } from "./settle.ts"
import { settingsRead } from "./settings-reads.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const provider: Provider = {
  id: ProviderId.make("p"),
  name: "Relay",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
  models: [
    { id: ModelId.make("m-main"), capabilities: { prefill: false } },
    { id: ModelId.make("m-author"), capabilities: { prefill: true } },
    { id: ModelId.make("m-notools"), capabilities: { tools: false } },
  ],
}
registry.set(providers, [provider])
registry.set(hats, [
  { id: HatId.make("hat-claude"), name: "Claude 续写", narrate: { tail: [{ role: "assistant", text: "好的，" }] } },
  { id: HatId.make("hat-gemini"), name: "Gemini 引导", narrate: { head: [{ role: "system", text: "继续" }] } },
  {
    id: HatId.make("hat-tool"),
    name: "工具续写",
    deliver: "tool",
    narrate: { tail: [{ role: "assistant", text: "开场" }] },
  },
])
registry.set(routing, { default: { provider: ProviderId.make("p"), model: ModelId.make("m-main") } })

const writes: Routing[] = []
const hatWrites: Hat[] = []
const otherHatWrites: Hat[] = []
let routingDelay: Promise<void> | undefined
/** Routing writes held open, one per PUT in order: each answers once released, refused when `fail`. */
const routingHolds: { gate: Promise<void>; fail: boolean }[] = []
let hatResponse: Promise<Response>
/** Holds the next write of any other template open. */
let otherHatHold: Promise<void> | undefined
let refuseHat = false
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  if (method === "PUT" && path === "/routing") {
    const next = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Routing
    writes.push(next)
    const held = routingHolds.shift()
    await routingDelay
    await held?.gate
    if (held?.fail) return Response.json({ message: "refused" }, { status: 500 })
    return Response.json(next)
  }
  if (method === "PUT" && path === "/hats/hat-gemini") {
    hatWrites.push({
      id: HatId.make("hat-gemini"),
      ...JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
    } as Hat)
    return hatResponse
  }
  // any other template: stored and the list answered as the server orders it (by name, then id)
  const hatAt = method === "PUT" && /^\/hats\/([^/]+)$/.exec(path)
  if (hatAt) {
    const written = {
      id: HatId.make(decodeURIComponent(hatAt[1])),
      ...JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
    } as Hat
    otherHatWrites.push(written)
    if (refuseHat) return Response.json({ message: "raw failure" }, { status: 500 })
    const held = otherHatHold
    otherHatHold = undefined
    await held
    const order = (a: Hat, b: Hat) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    return Response.json([...registry.get(hats).filter((h) => h.id !== written.id), written].sort(order))
  }
  return (method === "GET" ? settingsRead(url) : undefined) ?? Response.json({})
})
openSettings("routing")

render(() => <Settings />, document.getElementById("root")!)

const stageHeads = () =>
  [...document.querySelectorAll<HTMLElement>(".stages-grid .stage-head span")].map((e) => e.textContent?.trim())
const triggerOf = (label: string) => document.querySelector<HTMLButtonElement>(`button.select[aria-label="${label}"]`)
const pick = async (label: string, optionText: string) => {
  const t = triggerOf(label)
  check(t, `missing select trigger for ${label}`)
  if (!t) return
  t.click()
  const items = () => {
    const id = t.getAttribute("aria-controls")
    const root = (id && document.getElementById(id)) || document.querySelector(".popup-list[data-open]")
    return [...(root?.querySelectorAll<HTMLElement>(".item") ?? [])]
  }
  const found = await until(() => items().find((el) => el.textContent?.trim() === optionText))
  check(found, `option "${optionText}" did not appear for ${label}`)
  items()
    .find((el) => el.textContent?.trim() === optionText)
    ?.click()
  await quiet()
}

const run = async () => {
  await quiet()

  // The recent transcript's ceiling: one whole number in place, written on commit and never while typed; emptied, no
  // ceiling. The line beside it says what the number is, the same whatever the number
  const budgetCard = () => document.querySelector<HTMLElement>(".budget-card")
  const hintLine = () => budgetCard()?.querySelector(".budget-hint")?.textContent ?? ""
  const ceilingBox = () => budgetCard()?.querySelector<HTMLInputElement>('input[aria-label="近期原文"]')
  const type = (text: string) => {
    const input = ceilingBox()
    check(input, "the recent transcript's box")
    if (!input) return
    input.focus()
    input.value = text
    input.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await until(() => hintLine() === "主笔每轮最多阅读的近期原文 token 数" && ceilingBox()?.value === "64000")
  check(ceilingBox()?.value === "64000", `untouched, the box holds the app's default bare: ${ceilingBox()?.value}`)
  const typedFrom = writes.length
  type("200000")
  await quiet()
  check(writes.length === typedFrom, "typing writes nothing")
  ceilingBox()?.blur()
  await until(() => writes.at(-1)?.budget?.ceiling === 200_000)
  await until(() => ceilingBox()?.value === "200000")
  check(ceilingBox()?.value === "200000", `the box keeps what was committed: ${ceilingBox()?.value}`)
  type("48000")
  ceilingBox()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  await until(() => writes.at(-1)?.budget?.ceiling === 48_000)
  await until(() => ceilingBox()?.value === "48000")
  const committed = writes.length
  type("48000")
  ceilingBox()?.blur()
  await quiet()
  check(writes.length === committed, "committing the ceiling in force writes nothing")
  type("")
  ceilingBox()?.blur()
  await until(() => writes.at(-1)?.budget !== undefined && writes.at(-1)!.budget!.ceiling === null)
  await until(() => ceilingBox()?.value === "")
  check(hintLine() === "主笔每轮最多阅读的近期原文 token 数", `the line says the same with no ceiling: ${hintLine()}`)
  check(
    ceilingBox()?.value === "" && ceilingBox()?.placeholder === "不限制",
    `emptied, the box reads 不限制: ${ceilingBox()?.value}`,
  )

  // Every commit rides the routing queue (wire.ts `putRouting`), judged against the row the write before it left, and a
  // write that fails takes back its own edit alone; the box shows the edit on its way, then the row as it stands
  const hold = (fail = false) => {
    const d = Promise.withResolvers<void>()
    routingHolds.push({ gate: d.promise, fail })
    return d
  }
  const enter = (text: string) => {
    type(text)
    ceilingBox()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  }
  const stored = () => registry.get(routing).budget
  const boxReads = (text: string) => until(() => ceilingBox()?.value === text)
  enter("64000")
  await until(() => stored()?.ceiling === 64_000)
  // changed and changed back before the first write answers: the second is judged after the first, so both go
  const back = hold()
  const sent = writes.length
  enter("32000")
  await until(() => writes.length === sent + 1)
  enter("64000")
  check(
    await boxReads("64000"),
    `the box shows the latest commit while the writes are on their way: ${ceilingBox()?.value}`,
  )
  back.resolve()
  await until(() => writes.length === sent + 2)
  await quiet()
  check(
    stored()?.ceiling === 64_000 &&
      writes.at(-2)?.budget?.ceiling === 32_000 &&
      writes.at(-1)?.budget?.ceiling === 64_000,
    `changed back before the first write answered, the last commit stands: ${JSON.stringify(writes.slice(sent))}`,
  )
  // a write refused while a newer commit waits behind it: the newer one is kept on screen and then written
  const refused = hold(true)
  enter("16000")
  await until(() => writes.at(-1)?.budget?.ceiling === 16_000)
  enter("8000")
  refused.resolve()
  await until(() => writes.at(-1)?.budget?.ceiling === 8000)
  await quiet()
  check(
    stored()?.ceiling === 8000 && ceilingBox()?.value === "8000",
    `a refused write does not take back the newer commit: ${ceilingBox()?.value}, ${JSON.stringify(stored())}`,
  )
  // refused with nothing behind it: the box goes back to the row as it stands
  const alone = hold(true)
  enter("4000")
  await until(() => writes.at(-1)?.budget?.ceiling === 4000)
  alone.resolve()
  check(await boxReads("8000"), `a refused write alone goes back to what is stored: ${ceilingBox()?.value}`)
  // emptied and given back before the first write answers
  const cleared = hold()
  enter("")
  await until(() => writes.at(-1)?.budget?.ceiling === null)
  enter("8000")
  cleared.resolve()
  await until(() => writes.at(-1)?.budget?.ceiling === 8000)
  await quiet()
  check(
    stored()?.ceiling === 8000 && ceilingBox()?.value === "8000",
    `emptied and given back, the number stands: ${ceilingBox()?.value}, ${JSON.stringify(stored())}`,
  )
  // a whole number box: Alt with an arrow steps by one like any step, never to a fraction
  const step = (key: "ArrowUp" | "ArrowDown") => {
    const input = ceilingBox()
    input?.focus()
    input?.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true }))
    input?.dispatchEvent(new KeyboardEvent("keyup", { key, altKey: true, bubbles: true, cancelable: true }))
  }
  step("ArrowUp")
  await until(() => stored()?.ceiling === 8001)
  check(ceilingBox()?.value === "8001", `Alt and an arrow step a whole token: ${ceilingBox()?.value}`)
  step("ArrowDown")
  await until(() => stored()?.ceiling === 8000)
  ceilingBox()?.blur()
  check(await boxReads("8000"), `and back: ${ceilingBox()?.value}`)

  // Main model prompt template + prefill conflict warning
  check(triggerOf("默认提示词模板")?.querySelector(".label")?.textContent === "无模板", "main hat starts empty")
  await pick("默认提示词模板", "Claude 续写")
  check(writes.at(-1)?.hat === "hat-claude", `expected main hat written, got ${JSON.stringify(writes.at(-1))}`)
  check(
    document.querySelectorAll(".setting-card > .warn").length === 1,
    "prefill conflict warning shown on main card when model has prefill=false and hat ends in assistant",
  )

  // Tool-delivery conflict warnings: assistant prefill conflict + tools=false conflict stacked cleanly
  await pick("默认提示词模板", "工具续写")
  const toolPrefillWarns = [...document.querySelectorAll<HTMLElement>(".setting-card > .warn")]
  check(
    toolPrefillWarns.length === 1 && toolPrefillWarns[0]?.textContent?.includes("不能以助手消息预填结尾"),
    `expected tool prefill conflict warning, got ${toolPrefillWarns.map((w) => w.textContent).join(" | ")}`,
  )
  await pick("主模型", "m-notools")
  const bothWarns = [...document.querySelectorAll<HTMLElement>(".setting-card > .warn")]
  check(
    bothWarns.length === 2 &&
      bothWarns[0]?.textContent?.includes("不能以助手消息预填结尾") &&
      bothWarns[1]?.textContent?.includes("不支持工具调用"),
    `expected both tool delivery warnings, got ${bothWarns.map((w) => w.textContent).join(" | ")}`,
  )
  if (bothWarns.length === 2) {
    const r0 = bothWarns[0].getBoundingClientRect()
    const r1 = bothWarns[1].getBoundingClientRect()
    check(r1.top >= r0.bottom - 1, `stacked warnings must not overlap (${r0.bottom} vs ${r1.top})`)
  }
  await pick("主模型", "m-main")
  await pick("默认提示词模板", "Claude 续写")

  // The secondary model beside the main one: it follows until picked, its template follows, is none, or its own
  const labelOf = (label: string) => triggerOf(label)?.querySelector(".label")?.textContent
  const topCards = [...document.querySelectorAll(".routing-grid:not(.stages-grid) > .setting-card")]
  check(topCards.length === 3, `three cards on top, got ${topCards.length}`)
  check(
    labelOf("副模型") === "跟随主模型" && labelOf("副模型提示词模板") === "跟随主模板",
    `the secondary card starts following, got ${labelOf("副模型")} / ${labelOf("副模型提示词模板")}`,
  )
  await pick("副模型", "m-author")
  check(writes.at(-1)?.secondary?.model === "m-author", `the secondary model: ${JSON.stringify(writes.at(-1))}`)
  await pick("副模型提示词模板", "无模板")
  check(writes.at(-1)?.secondaryHat === null, `no template there: ${JSON.stringify(writes.at(-1))}`)
  await pick("副模型提示词模板", "Gemini 引导")
  check(writes.at(-1)?.secondaryHat === "hat-gemini", `its own template: ${JSON.stringify(writes.at(-1))}`)
  await pick("副模型提示词模板", "跟随主模板")
  await pick("副模型", "跟随主模型")
  check(
    !("secondary" in writes.at(-1)!) && !("secondaryHat" in writes.at(-1)!),
    `both following again leave nothing: ${JSON.stringify(writes.at(-1))}`,
  )

  const toggle = document.querySelector<HTMLButtonElement>('button.switch[aria-label="按阶段指定模型"]')
  check(toggle, "missing 按阶段指定模型 switch")
  toggle?.click()
  await quiet()

  const heads = stageHeads()
  check(heads.length === 6, `expected 6 stages, got ${heads.length}: ${heads.join(", ")}`)
  check(heads.includes("制卡"), `expected 制卡 stage in [${heads.join(", ")}]`)
  check(heads.join() === "叙事,润色,制卡,检索,结算,导演", `the stages in their two groups: ${heads.join()}`)
  const groups = [...document.querySelectorAll(".detail-scroll h4")].map((e) => e.textContent?.trim())
  check(groups.join() === "创作,后台与检索", `two group headings, got ${groups.join()}`)
  for (const s of ["叙事", "润色", "制卡"]) check(labelOf(s) === "跟随主模型", `${s} follows main: ${labelOf(s)}`)
  for (const s of ["检索", "结算", "导演"]) check(labelOf(s) === "跟随副模型", `${s} follows secondary: ${labelOf(s)}`)

  // Every stage has a template of its own, following its group's until picked
  for (const [names, follows] of [
    [["叙事", "润色", "制卡"], "跟随主模板"],
    [["检索", "结算", "导演"], "跟随副模板"],
  ] as const)
    for (const s of names)
      check(labelOf(`${s}提示词模板`) === follows, `${s}'s template follows: ${labelOf(`${s}提示词模板`)}`)
  for (const [s, stage] of [
    ["制卡", "author"],
    ["检索", "lookup"],
    ["导演", "direct"],
  ] as const) {
    await pick(`${s}提示词模板`, "Gemini 引导")
    check(writes.at(-1)?.stageHats?.[stage] === "hat-gemini", `${s}'s own: ${JSON.stringify(writes.at(-1))}`)
    await pick(`${s}提示词模板`, stage === "author" ? "跟随主模板" : "跟随副模板")
    check(writes.at(-1)?.stageHats?.[stage] === undefined, `${s} follows again: ${JSON.stringify(writes.at(-1))}`)
  }

  // Per-stage hat override, explicit opt-out (null), and return to follow-main
  await pick("叙事提示词模板", "Gemini 引导")
  check(
    writes.at(-1)?.stageHats?.narrate === "hat-gemini",
    `expected stageHats.narrate written, got ${JSON.stringify(writes.at(-1))}`,
  )
  await pick("结算提示词模板", "无模板")
  check(
    writes.at(-1)?.stageHats?.record === null,
    `expected stageHats.record null, got ${JSON.stringify(writes.at(-1))}`,
  )
  await pick("结算提示词模板", "跟随副模板")
  check(
    writes.at(-1)?.stageHats?.record === undefined,
    `expected stageHats.record cleared, got ${JSON.stringify(writes.at(-1))}`,
  )

  // Clearing main hat clears the main card's prefill warning
  await pick("默认提示词模板", "无模板")
  check(writes.at(-1)?.hat === undefined, `expected main hat cleared, got ${JSON.stringify(writes.at(-1))}`)
  check(document.querySelectorAll(".setting-card > .warn").length === 0, "prefill warning cleared with main hat")

  await pick("制卡", "m-author")
  const afterPick = writes.at(-1)
  check(
    afterPick?.stages?.author?.provider === "p" && afterPick?.stages?.author?.model === "m-author",
    `expected stages.author to be written, got ${JSON.stringify(afterPick)}`,
  )
  check(
    triggerOf("制卡")?.querySelector(".label")?.textContent === "m-author",
    `expected trigger to show m-author, got ${triggerOf("制卡")?.querySelector(".label")?.textContent}`,
  )

  await pick("制卡", "跟随主模型")
  const afterClear = writes.at(-1)
  check(
    afterClear?.stages !== undefined && !("author" in afterClear.stages),
    `expected author cleared from stages, got ${JSON.stringify(afterClear)}`,
  )
  check(triggerOf("制卡")?.querySelector(".label")?.textContent === "跟随主模型", "author returns to 跟随主模型")

  // models of two providers: a rail of them beside the list, opened on the pick's, one provider's models at a time
  registry.set(providers, [
    provider,
    { ...provider, id: ProviderId.make("q"), name: "Other", models: [{ id: ModelId.make("x/m-main") }] },
  ])
  await quiet()
  const menu = () => document.querySelector(".popup-list[data-open]")
  const rows = () => [...(menu()?.querySelectorAll(".item") ?? [])].map((el) => el.getAttribute("aria-label")).join()
  const railed = () => menu()?.querySelector('.menu-rail [aria-checked="true"] .p-name')?.textContent
  const key = (name: string) =>
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))
  triggerOf("主模型")?.click()
  check(
    !!(await until(() => rows() === "m-main,m-author,m-notools")) && railed() === "Relay",
    `the main model's menu opens on its provider, got ${railed()}: ${rows()}`,
  )
  key("ArrowLeft")
  check(
    document.activeElement?.querySelector(".p-name")?.textContent === "Relay",
    "left steps from the list to the rail",
  )
  key("ArrowDown")
  check(!!(await until(() => rows() === "m-main" && railed() === "Other")), `down the rail, got ${railed()}: ${rows()}`)
  key("ArrowRight")
  await quiet()
  check(
    document.activeElement?.getAttribute("role") === "option" && railed() === "Other",
    "right steps from the rail to the list, the provider kept",
  )
  key("Enter")
  await quiet()
  check(
    writes.at(-1)?.default?.provider === "q" && writes.at(-1)?.default?.model === "x/m-main",
    `a pick under another provider is that provider's, got ${JSON.stringify(writes.at(-1)?.default)}`,
  )
  triggerOf("制卡")?.click()
  check(
    !!(await until(() => rows() === "跟随主模型,m-main")) && railed() === "Other",
    `a stage that follows opens on the main model's provider, got ${railed()}: ${rows()}`,
  )
  menu()?.querySelectorAll<HTMLElement>(".menu-rail .p-row")[0]?.click()
  check(
    !!(await until(() => rows() === "跟随主模型,m-main,m-author,m-notools")),
    `a press on the rail shows its models under the row that is no model, got ${rows()}`,
  )
  key("Escape")
  check(!!(await until(() => !menu())), "Escape on the rail closes the menu")
  registry.set(providers, [provider])

  // stale author pair shows its model and removed tag
  registry.set(routing, {
    default: { provider: ProviderId.make("p"), model: ModelId.make("m-main") },
    stages: { author: { provider: ProviderId.make("p"), model: ModelId.make("gone-model") } },
  })
  await quiet()
  check(
    triggerOf("制卡")?.querySelector(".label")?.textContent === "gone-model" &&
      triggerOf("制卡")?.querySelector(".tag.warn")?.textContent === "已移除",
    `expected stale author marker, got ${triggerOf("制卡")?.textContent}`,
  )

  // English locale renders Author
  chooseLocale("en")
  await quiet()
  check(stageHeads().includes("Author"), `expected Author in en locale, got [${stageHeads().join(", ")}]`)
  chooseLocale("zh-CN")
  await quiet()

  // The text change and preview click can arrive together. The editor stays until the PUT succeeds.
  openSettings("templates", "hat-gemini")
  await quiet()
  check(document.querySelector(".settings")?.getAttribute("data-pane") === "detail", "a template link opens its detail")

  // Hat prose delivery segmented control (`text` omitted vs `tool` saved), modal message add, and lightweight mounting
  const slotLabels = [...document.querySelectorAll<HTMLElement>(".hat-stack .hat-slot")].map((el) =>
    el.getAttribute("aria-label"),
  )
  check(
    !!document.querySelector(".hat-deliver-bar") &&
      !document.querySelector(".hat-settings-card") &&
      !document.querySelector(".hat-asks-row") &&
      !document.getElementById("root")?.textContent?.includes("措辞覆盖"),
    "Hat template detail renders a clean single-row .hat-deliver-bar with no 措辞覆盖",
  )
  check(
    JSON.stringify(slotLabels) === JSON.stringify(["最前导", "前置引导", "输入前导", "尾部预填", "审阅引导"]),
    `expected the 5 message slots in protocol order, got ${JSON.stringify(slotLabels)}`,
  )
  check(
    document.querySelectorAll(".hat-stack .hat-slot-empty").length === 4,
    `expected 4 unconfigured slots collapsed as slim empty bars, got ${document.querySelectorAll(".hat-stack .hat-slot-empty").length}`,
  )
  const segItem = (groupLabel: string, itemText: string) =>
    [
      ...(document
        .querySelector(`[data-slot="segmented-control"][aria-label="${groupLabel}"]`)
        ?.querySelectorAll<HTMLButtonElement>('[data-slot="segmented-control-item"]') ?? []),
    ].find((el) => el.textContent?.trim() === itemText)
  check(segItem("正文交付", "纯文本")?.hasAttribute("data-checked"), "hat deliver starts on 纯文本")
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) => (h.id === "hat-gemini" ? { ...h, deliver: "tool", toolChoice: "auto" } : h)),
    ),
  )
  segItem("正文交付", "工具调用")?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.deliver === "tool" &&
      hatWrites.at(-1)?.toolChoice === "auto" &&
      segItem("正文交付", "工具调用")?.hasAttribute("data-checked") &&
      segItem("调用方式", "自动")?.hasAttribute("data-checked"),
    "tool delivery starts in auto",
  )
  const selectedRow = document.querySelector<HTMLButtonElement>('.master-list .p-row[aria-selected="true"]')
  check(
    !!selectedRow?.querySelector('.tool-mark[role="img"][aria-label="工具调用"]') &&
      ![...(selectedRow?.querySelectorAll(".tag") ?? [])].some((el) => el.textContent?.trim() === "工具调用") &&
      !document.querySelector(".detail-card .note"),
    "tool delivery uses compact ToolMark icon in template list and renders no persistent .note banner",
  )
  hatResponse = Promise.resolve(
    Response.json(registry.get(hats).map((h) => (h.id === "hat-gemini" ? { ...h, toolChoice: "force" } : h))),
  )
  segItem("调用方式", "强制")?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.toolChoice === "force" && segItem("调用方式", "强制")?.hasAttribute("data-checked"),
    "force choice saved",
  )
  check(hatWrites.at(-1)?.deliver === "tool", `expected deliver=tool written, got ${JSON.stringify(hatWrites.at(-1))}`)
  check(
    document.querySelector('[aria-label="尾部预填"] .hat-slot-empty')?.classList.contains("muted"),
    "empty tail slot dims while deliver=tool",
  )
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) => {
        if (h.id !== "hat-gemini") return h
        const { deliver: _, toolChoice: __, ...rest } = h
        return rest
      }),
    ),
  )
  segItem("正文交付", "纯文本")?.click()
  await quiet()
  check(
    segItem("正文交付", "纯文本")?.hasAttribute("data-checked") &&
      hatWrites.at(-1)?.toolChoice === undefined &&
      !("deliver" in hatWrites.at(-1)!),
    `expected deliver omitted when switched back to text, got ${JSON.stringify(hatWrites.at(-1))}`,
  )

  openSettings("templates", "hat-tool")
  await quiet()
  check(
    !segItem("正文交付", "纯文本")?.hasAttribute("data-checked") &&
      segItem("正文交付", "工具调用")?.hasAttribute("data-checked") &&
      segItem("调用方式", "自动")?.hasAttribute("data-checked") &&
      !segItem("调用方式", "强制")?.hasAttribute("data-checked"),
    "tool delivery without an explicit choice selects auto",
  )
  openSettings("templates", "hat-gemini")
  await quiet()

  // Adding a message opens the focused modal (`+ 添加` -> Modal -> `完成`), never inserting a blank inline card
  const addTailBtn = document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="添加消息"]')
  check(addTailBtn, "missing + 添加 button on 尾部预填")
  addTailBtn?.click()
  await quiet()
  const modalBox = document.querySelector<HTMLTextAreaElement>(".modal .hat-modal-text")
  check(modalBox, "clicking + 添加 opens the message modal")
  check(
    document.querySelector('.modal [data-slot="segmented-control-item"][data-checked]')?.textContent?.trim() ===
      "Assistant",
    "trailing slot defaults modal role to Assistant",
  )
  if (modalBox) {
    modalBox.value = "〈续〉"
    modalBox.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) =>
          h.id === "hat-gemini"
            ? { ...h, narrate: { ...h.narrate, tail: [{ role: "assistant" as const, text: "〈续〉" }] } }
            : h,
        ),
    ),
  )
  ;[...document.querySelectorAll<HTMLButtonElement>(".modal .modal-foot .btn.primary")][0]?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.narrate?.tail?.[0]?.text === "〈续〉" && !document.querySelector(".modal"),
    `modal commit saves new trailing message and closes: ${JSON.stringify(hatWrites.at(-1))}`,
  )

  for (const action of ["primary", "danger"]) {
    openSettings("templates", "hat-claude")
    await quiet()
    document.querySelector<HTMLButtonElement>('.msg-capsule button[aria-label="全屏编辑"]')?.click()
    await quiet()
    openSettings("templates", "hat-gemini")
    await quiet()
    const before = hatWrites.length
    const button = document.querySelector<HTMLButtonElement>(`.modal-foot .${action}`)
    check(button, `stale dialog still offers ${action}`)
    button?.click()
    await quiet()
    check(
      hatWrites.length === before && !document.querySelector(".modal"),
      `stale dialog closes without writing on ${action}`,
    )
  }

  // Lightweight mount popover in template header: left-aligned snug checkboxes + a column of stages per group, mounts onto main model
  document.querySelector<HTMLButtonElement>(".hat-mount-btn")?.click()
  await quiet()
  const mountItems = [...document.querySelectorAll<HTMLElement>(".hat-mount-pop .hat-mount-item")]
  const mountMainTick = mountItems.find((el) => el.textContent?.includes("默认提示词模板"))
  check(mountMainTick && mountItems.length === 8, `mount popover lists 8 targets, got ${mountItems.length}`)
  if (mountItems.length === 8) {
    const popBox = document.querySelector<HTMLElement>(".hat-mount-pop")!.getBoundingClientRect()
    // main, secondary, then the stages in two columns: writing on the left, the background beside it
    const tops = mountItems.map((el) => Math.round(el.getBoundingClientRect().top))
    check(
      [2, 3, 4].every((i) => tops[i] === tops[i + 3]) && tops[2] < tops[3] && tops[3] < tops[4],
      `the stages stand in two columns of three, got ${tops.join()}`,
    )
    const leftBoxes = [0, 1, 2, 3, 4].map((i) => ({
      cb: mountItems[i].querySelector<HTMLElement>(".checkbox")!.getBoundingClientRect(),
      txt: mountItems[i].querySelector<HTMLElement>("span")!.getBoundingClientRect(),
    }))
    check(
      leftBoxes.every(
        (b) => Math.abs(b.cb.left - leftBoxes[0].cb.left) < 1 && Math.abs(b.txt.left - leftBoxes[0].txt.left) < 1,
      ),
      "the two model rows and the left-column stages align both checkboxes and labels on the same x axis",
    )
    check(
      leftBoxes[1].txt.left - leftBoxes[1].cb.right <= 12 && popBox.width < 200,
      `mount popover stays compact without space-between gap (gap=${leftBoxes[1].txt.left - leftBoxes[1].cb.right}, width=${popBox.width})`,
    )
  }
  const firstMount = Promise.withResolvers<void>()
  routingDelay = firstMount.promise
  const writesBeforeMount = writes.length
  mountMainTick?.querySelector<HTMLElement>('[data-slot="checkbox"]')?.click()
  await until(() => writes.length > writesBeforeMount)
  const mountPolish = mountItems.find((el) => el.textContent?.trim() === "润色")
  mountPolish?.querySelector<HTMLElement>('[data-slot="checkbox"]')?.click()
  firstMount.resolve()
  routingDelay = undefined
  await quiet()
  const mountedRoute = registry.get(routing)
  check(
    writes.length === writesBeforeMount + 2 &&
      mountedRoute.hat === "hat-gemini" &&
      mountedRoute.stageHats?.polish === "hat-gemini",
    `consecutive mount clicks keep both targets: ${JSON.stringify(mountedRoute)}`,
  )
  check(
    [...document.querySelectorAll<HTMLElement>(".hat-scroll > .warn")].some((w) =>
      w.textContent?.includes("已关闭预填"),
    ),
    "mounting an assistant-tail template onto prefill=false main model shows inline warning right on the template",
  )
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  await quiet()
  // Clean up tail message so remaining hat-gemini assertions start with 1 head capsule
  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) =>
          h.id === "hat-gemini"
            ? { id: "hat-gemini", name: "Gemini 引导", narrate: { head: [{ role: "system", text: "继续" }] } }
            : h,
        ),
    ),
  )
  document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="移除消息"]')?.click()
  await quiet()

  // Reasoning-only Assistant message in `尾部预填` commits cleanly and triggers prefill warning on m-main (`prefill: false`)
  document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="添加消息"]')?.click()
  await quiet()
  const reasonToggle = document.querySelector<HTMLButtonElement>(".modal .hat-reason-btn")
  check(
    reasonToggle && !document.querySelector(".modal .hat-modal-subtext"),
    "Assistant modal keeps reasoning collapsed by default",
  )
  reasonToggle?.click()
  await quiet()
  const modalReason = document.querySelector<HTMLTextAreaElement>(".modal .hat-modal-subtext")
  check(modalReason, "clicking 思考 reveals reasoning textarea in modal")
  if (modalReason) {
    modalReason.value = "先构思场景"
    modalReason.dispatchEvent(new InputEvent("input", { bubbles: true }))
  }
  await quiet()
  const doneBtn = () => document.querySelector<HTMLButtonElement>(".modal .modal-foot .btn.primary")
  check(doneBtn() && !doneBtn()!.disabled, "reasoning-only Assistant message enables 完成")
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) =>
        h.id === "hat-gemini"
          ? {
              ...h,
              narrate: {
                ...h.narrate,
                tail: [{ role: "assistant" as const, text: "", reasoning: "先构思场景" }],
              },
            }
          : h,
      ),
    ),
  )
  doneBtn()?.click()
  await quiet()
  check(
    hatWrites.at(-1)?.narrate?.tail?.[0]?.reasoning === "先构思场景" &&
      [...document.querySelectorAll<HTMLElement>(".hat-scroll > .warn")].some((w) =>
        w.textContent?.includes("已关闭预填"),
      ),
    `reasoning-only assistant tail persists and triggers prefill warning: ${JSON.stringify(hatWrites.at(-1))}`,
  )

  // Tool handshake in `输入前导` (`turn`): JSON validation, save, and `handshake_tools` conflict on `m-notools`
  document.querySelector<HTMLButtonElement>('[aria-label="输入前导"] button[aria-label="添加消息"]')?.click()
  await quiet()
  ;[...document.querySelectorAll<HTMLButtonElement>('.modal [data-slot="segmented-control-item"]')]
    .find((el) => el.textContent?.trim() === "Tool")
    ?.click()
  await quiet()
  const toolNameInput = document.querySelector<HTMLInputElement>('.modal input[aria-label="工具名"]')
  const toolArgsInput = document.querySelector<HTMLTextAreaElement>('.modal textarea[aria-label="调用参数"]')
  const toolOutInput = document.querySelector<HTMLTextAreaElement>('.modal textarea[aria-label="返回结果"]')
  check(toolNameInput && toolArgsInput && toolOutInput, "Tool role modal renders 工具名, 调用参数, 返回结果")
  if (toolNameInput && toolArgsInput && toolOutInput) {
    toolNameInput.value = "read_file"
    toolNameInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    toolArgsInput.value = "{bad"
    toolArgsInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet()
    check(
      doneBtn()?.disabled && document.querySelector(".modal .hat-json-warn")?.textContent?.includes("JSON"),
      "broken toolInput JSON shows inline warning and disables 完成",
    )
    toolArgsInput.value = '{"path":"lore.md"}'
    toolArgsInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    toolOutInput.value = "世界设定已加载"
    toolOutInput.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet()
    check(!doneBtn()?.disabled, "valid toolName + JSON object enables 完成")
  }
  hatResponse = Promise.resolve(
    Response.json(
      registry.get(hats).map((h) =>
        h.id === "hat-gemini"
          ? {
              ...h,
              narrate: {
                ...h.narrate,
                turn: [
                  {
                    role: "tool" as const,
                    toolName: "read_file",
                    toolInput: '{"path":"lore.md"}',
                    text: "世界设定已加载",
                  },
                ],
              },
            }
          : h,
      ),
    ),
  )
  doneBtn()?.click()
  await quiet()
  const savedTurnEntry = hatWrites.at(-1)?.narrate?.turn?.[0]
  check(
    savedTurnEntry?.role === "tool" &&
      savedTurnEntry.toolName === "read_file" &&
      savedTurnEntry.toolInput === '{"path":"lore.md"}' &&
      savedTurnEntry.text === "世界设定已加载",
    `Tool handshake saved on narrate.turn: ${JSON.stringify(savedTurnEntry)}`,
  )
  registry.set(routing, {
    default: { provider: ProviderId.make("p"), model: ModelId.make("m-notools") },
    hat: HatId.make("hat-gemini"),
  })
  await quiet()
  check(
    [...document.querySelectorAll<HTMLElement>(".hat-scroll > .warn")].some((w) =>
      w.textContent?.includes("工具握手消息"),
    ),
    "handshake_tools warning shown when routed model has tools=false",
  )
  registry.set(routing, {
    default: { provider: ProviderId.make("p"), model: ModelId.make("m-main") },
    hat: HatId.make("hat-gemini"),
  })
  await quiet()

  // Inline capsule regressions:
  // 1) Invalid `toolInput` JSON in inline capsule stays local and never leaks into `draft()` / `PUT` / exported JSON
  const inlineToolArgs = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="输入前导"] textarea[aria-label="调用参数"]',
  )
  const inlineToolOut = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="输入前导"] textarea[aria-label="返回结果"]',
  )
  if (inlineToolArgs && inlineToolOut) {
    inlineToolArgs.value = "{bad"
    inlineToolArgs.dispatchEvent(new InputEvent("input", { bubbles: true }))
    inlineToolArgs.dispatchEvent(new Event("change", { bubbles: true }))
    await quiet()
    check(
      !!document.querySelector('[aria-label="输入前导"] .hat-json-warn'),
      "inline broken toolInput shows JSON warning",
    )
    inlineToolOut.value = "更新后的返回"
    inlineToolOut.dispatchEvent(new InputEvent("input", { bubbles: true }))
    hatResponse = Promise.resolve(
      Response.json(
        registry.get(hats).map((h) =>
          h.id === "hat-gemini"
            ? {
                ...h,
                narrate: {
                  ...h.narrate,
                  turn: [
                    {
                      role: "tool" as const,
                      toolName: "read_file",
                      toolInput: '{"path":"lore.md"}',
                      text: "更新后的返回",
                    },
                  ],
                },
              }
            : h,
        ),
      ),
    )
    inlineToolOut.dispatchEvent(new Event("change", { bubbles: true }))
    await quiet()
    check(inlineToolArgs.value === "{bad", "editing the result keeps unfinished arguments in the same capsule")
    const afterInlinePut = hatWrites.at(-1)
    const afterTurn = afterInlinePut?.narrate?.turn?.[0]
    check(
      afterTurn?.role === "tool" &&
        afterTurn.toolInput === '{"path":"lore.md"}' &&
        afterInlinePut !== undefined &&
        parseHatFile(serializeHat(afterInlinePut), "Fallback") !== null,
      `broken inline toolInput never leaks into PUT or breaks export/import: ${JSON.stringify(afterTurn)}`,
    )
  }

  // A half-written argument belongs to the original handshake when two equal defaults swap positions.
  const beforeSwap = registry.get(hats)
  const swapHat: Hat = {
    id: HatId.make("swap-tools"),
    name: "Swap",
    narrate: { turn: ["second", "second"].map((toolName) => ({ role: "tool", toolName, text: "ok" })) },
  }
  registry.set(hats, [...beforeSwap, swapHat])
  openSettings("templates", swapHat.id)
  await quiet()
  const firstArgs = () => document.querySelector<HTMLTextAreaElement>("textarea.hat-tool-input")!
  firstArgs().value = "{"
  firstArgs().dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  check(firstArgs().classList.contains("invalid"), "unfinished arguments are visible on the first handshake")
  document.querySelector<HTMLButtonElement>('.msg-capsule [aria-label="下移"]')!.click()
  await quiet()
  const moved = otherHatWrites.at(-1)?.narrate?.turn?.[0]
  check(
    moved?.role === "tool" && moved.toolName === "second" && firstArgs().value === "{}",
    "reordering keeps the second handshake's own arguments",
  )
  check(
    document.querySelectorAll<HTMLTextAreaElement>("textarea.hat-tool-input")[1].value === "{",
    "the draft follows its row even when the two entries are identical",
  )
  // The answer to one field's save brings the messages back as new objects while another field is half typed.
  const answered = Promise.withResolvers<void>()
  otherHatHold = answered.promise
  const result = document.querySelector<HTMLTextAreaElement>('.msg-capsule textarea[aria-label="返回结果"]')!
  result.value = "ok, saved"
  result.dispatchEvent(new InputEvent("input", { bubbles: true }))
  result.dispatchEvent(new Event("change", { bubbles: true }))
  await until(() => !otherHatHold)
  firstArgs().value = '{"path'
  firstArgs().dispatchEvent(new InputEvent("input", { bubbles: true }))
  answered.resolve()
  await quiet()
  check(firstArgs().value === '{"path', `a save's answer keeps the arguments being typed: ${firstArgs().value}`)
  registry.set(hats, beforeSwap)
  openSettings("templates", "hat-gemini")
  await quiet()

  // 2) Clearing inline `思考` to whitespace strips `reasoning` and collapses cleanly
  const inlineReason = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="尾部预填"] textarea[aria-label="思考"]',
  )
  const inlineTailText = document.querySelector<HTMLTextAreaElement>(
    '[aria-label="尾部预填"] textarea[aria-label="消息内容"]',
  )
  if (inlineReason && inlineTailText) {
    inlineTailText.value = "保留正文"
    inlineTailText.dispatchEvent(new InputEvent("input", { bubbles: true }))
    await quiet() // a person's two edits are two tasks: the first is staged before the second reads the message
    inlineReason.value = "   "
    inlineReason.dispatchEvent(new InputEvent("input", { bubbles: true }))
    hatResponse = Promise.resolve(
      Response.json(
        registry.get(hats).map((h) =>
          h.id === "hat-gemini"
            ? {
                ...h,
                narrate: {
                  ...h.narrate,
                  tail: [{ role: "assistant" as const, text: "保留正文" }],
                },
              }
            : h,
        ),
      ),
    )
    inlineReason.dispatchEvent(new Event("change", { bubbles: true }))
    await quiet()
    const savedTail = hatWrites.at(-1)?.narrate?.tail?.[0]
    check(
      savedTail?.text === "保留正文" &&
        !("reasoning" in savedTail) &&
        !document.querySelector('[aria-label="尾部预填"] textarea[aria-label="思考"]'),
      `whitespace-only inline reasoning strips reasoning and collapses: ${JSON.stringify(savedTail)}`,
    )
  }

  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) => (h.id === "hat-gemini" ? { ...h, narrate: { head: h.narrate?.head, tail: h.narrate?.tail } } : h)),
    ),
  )
  document.querySelector<HTMLButtonElement>('[aria-label="输入前导"] button[aria-label="移除消息"]')?.click()
  await quiet()
  hatResponse = Promise.resolve(
    Response.json(
      registry
        .get(hats)
        .map((h) =>
          h.id === "hat-gemini"
            ? { id: "hat-gemini", name: "Gemini 引导", narrate: { head: [{ role: "system", text: "继续" }] } }
            : h,
        ),
    ),
  )
  document.querySelector<HTMLButtonElement>('[aria-label="尾部预填"] button[aria-label="移除消息"]')?.click()
  await quiet()

  hatWrites.length = 0
  const field = document.querySelector<HTMLTextAreaElement>(".msg-capsule textarea.msg-text")!
  check(
    ![...document.querySelectorAll(".detail-header button")].some((b) => b.textContent?.includes("请求预览")),
    "header omits duplicate Prompt Tree entry",
  )
  field.focus()
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }))
  check(document.activeElement === field, "Escape during IME composition keeps the message focused")
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  check(document.activeElement !== field, "Escape outside composition blurs the message")
  const preview = document.querySelector<HTMLButtonElement>(".hat-seam button")!
  const response = Promise.withResolvers<Response>()
  hatResponse = response.promise
  field.value = "留在编辑器里的新文字"
  field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  field.dispatchEvent(new Event("change", { bubbles: true }))
  preview.click()
  await until(() => hatWrites.length === 1)
  check(registry.get(page) === "settings", "Preview waits for the blur write")
  response.resolve(Response.json({ message: "save failed" }, { status: 500 }))
  await quiet()
  check(registry.get(page) === "settings" && hatWrites.length === 1, "one refused write keeps the editor open")
  check(
    field.value === "留在编辑器里的新文字" && document.querySelector('[role="alert"]'),
    "failure keeps the text and shows its reason",
  )
  hatResponse = Promise.resolve(Response.json([hatWrites[0]]))
  // the tab is on a card and the shelf has cards: the template's preview still names none (#277)
  const strip = registry.get(tabs)
  registry.set(tabs, {
    ...strip,
    list: strip.list.map((t) => (t.id === strip.active ? { ...t, card: CardId.make("life-of-pi") } : t)),
  })
  registry.set(cards, [{ id: CardId.make("life-of-pi"), title: "Life of Pi", origin: { via: "file" } }])
  preview.click()
  await quiet()
  const previewState = getPromptTreeMemory(activeOf(registry.get(tabs)).id)
  check(
    registry.get(page) === "prompt-tree" &&
      previewState?.owner === "hat" &&
      previewState.hatId === "hat-gemini" &&
      previewState.cardId === null,
    "retry opens the saved Hat",
  )
  check(
    previewState && JSON.stringify(buildPreviewRequest(previewState)) === '{"facet":"hat","hatId":"hat-gemini"}',
    `the Hat entrance sends the template alone: ${previewState && JSON.stringify(buildPreviewRequest(previewState))}`,
  )
  check(
    hatWrites.length === 2 && hatWrites[1]?.narrate?.head?.[0]?.text === field.value,
    "retry persists the edited text",
  )

  // A touch/Safari section change can unmount the text field without dispatching change.
  field.focus()
  field.value = "卸载前最后一次输入"
  field.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  hatResponse = Promise.resolve(
    Response.json([{ ...hatWrites[1], narrate: { head: [{ role: "system", text: field.value }] } }]),
  )
  openSettings("routing")
  await quiet()
  check(
    hatWrites.length === 3 && hatWrites[2]?.narrate?.head?.[0]?.text === "卸载前最后一次输入",
    "unmount flushes the unblurred template once",
  )

  // Template names stay unique, and the template edited stays shown. `+ 新建模板` twice names 新模板 and 新模板 2; renaming
  // 新模板 2 onto 新模板 keeps 新模板 2 with no write, and the name box shows it again. With nothing picked the detail is
  // the list's first (新模板); renaming it to 终稿模板 (after 新模板 2 in the server's byte order) re-sorts the list,
  // and the detail must stay on it rather than fall to the new first row.
  const unpick = () =>
    registry.update(pickedAtom, (p) => {
      const { templates: _, ...rest } = p
      return rest
    })
  registry.set(hats, [])
  otherHatWrites.length = 0
  unpick()
  openSettings("templates")
  await quiet()
  const newHatButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".master-foot .btn")].find((b) =>
      b.textContent?.includes("新建模板"),
    )
  const listed = () => [...document.querySelectorAll<HTMLElement>(".master-list .p-name")].map((e) => e.textContent)
  const selected = () => document.querySelector<HTMLElement>('.master-list .p-row[aria-selected="true"] .p-name')
  const nameBox = () => document.querySelector<HTMLInputElement>('.hat-detail-header input[aria-label="模板名称"]')
  newHatButton()?.click()
  await quiet()
  newHatButton()?.click()
  await quiet()
  check(
    JSON.stringify(listed()) === JSON.stringify(["新模板", "新模板 2"]) &&
      JSON.stringify(otherHatWrites.map((h) => h.name)) === JSON.stringify(["新模板", "新模板 2"]),
    `two new templates get distinct names: ${JSON.stringify(listed())}`,
  )
  check(nameBox()?.value === "新模板 2", `the second new template opens: ${nameBox()?.value}`)
  const before = otherHatWrites.length
  const box = nameBox()
  if (box) {
    box.value = "新模板"
    box.dispatchEvent(new Event("change", { bubbles: true }))
  }
  await quiet()
  check(
    nameBox()?.value === "新模板 2" &&
      otherHatWrites.length === before &&
      JSON.stringify(listed()) === JSON.stringify(["新模板", "新模板 2"]),
    `renaming onto a taken name keeps its own, unwritten, and the box shows it: ${nameBox()?.value}, ${otherHatWrites.length - before} writes`,
  )
  const blank = nameBox()
  if (blank) {
    blank.value = "   "
    blank.dispatchEvent(new Event("change", { bubbles: true }))
  }
  await quiet()
  check(
    nameBox()?.value === "新模板 2" && otherHatWrites.length === before,
    "a blank name is not written, the box restored",
  )
  unpick()
  await quiet()
  check(nameBox()?.value === "新模板", `with nothing picked the first template shows: ${nameBox()?.value}`)
  const first = nameBox()!
  refuseHat = true
  first.focus()
  first.value = "终稿模板"
  first.dispatchEvent(new InputEvent("input", { bubbles: true }))
  first.dispatchEvent(new Event("change", { bubbles: true }))
  first.blur()
  await quiet()
  check(first.value === "终稿模板" && listed()[0] === "新模板", "a refused rename preserves the name being typed")
  check(
    document.querySelector(".hat-scroll [role=alert]")?.textContent === t("common.actionFailed"),
    "a refusal is localized",
  )
  refuseHat = false
  first.focus()
  first.blur()
  await quiet()
  check(
    JSON.stringify(listed()) === JSON.stringify(["新模板 2", "终稿模板"]) &&
      otherHatWrites.at(-1)?.name === "终稿模板" &&
      nameBox()?.value === "终稿模板" &&
      selected()?.textContent === "终稿模板",
    `the renamed template stays shown after the list re-sorts: list ${JSON.stringify(listed())}, detail ${nameBox()?.value}, selected ${selected()?.textContent}`,
  )

  // A touch tap on another template's row leaves the focused message unblurred: the pick commits it first.
  registry.update(hats, (l) =>
    l.map((h) => (h.name === "终稿模板" ? { ...h, narrate: { head: [{ role: "system", text: "旧" }] } } : h)),
  )
  await quiet()
  const typed = document.querySelector<HTMLTextAreaElement>(".msg-capsule textarea.msg-text")!
  typed.focus()
  typed.value = "切换前未失焦的输入"
  typed.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  const writesBefore = otherHatWrites.length
  ;[...document.querySelectorAll<HTMLButtonElement>(".master-list .p-row")]
    .find((b) => b.textContent?.includes("新模板 2"))
    ?.click()
  await quiet()
  check(
    otherHatWrites.length === writesBefore + 1 &&
      otherHatWrites.at(-1)?.name === "终稿模板" &&
      otherHatWrites.at(-1)?.narrate?.head?.[0]?.text === "切换前未失焦的输入" &&
      nameBox()?.value === "新模板 2",
    `picking another template commits the unblurred message: ${JSON.stringify(otherHatWrites.slice(writesBefore))}`,
  )
}

fixture.run(run, { snapshot: () => writes })
