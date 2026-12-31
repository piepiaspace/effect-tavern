// The settings page's Agent section (#380) in a real browser (test/ui.ts), over the runtime's own roles and a stand-in
// server: the built-in roles at once, each with what its tasks run on; one page for every role, with the lines the task it
// shows has a use for; each setting written to that task alone, on the page or in its dialog; one model over many tasks,
// and the way back from it; what a model or a template cannot do said where it is chosen; and what each task is told
// weighed. On a phone the list, the role and the way back.
import { render } from "@solidjs/web"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { type AgentDelta, BUILTIN_AGENTS } from "@effect-tavern/runtime/src/agents/index.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { CardId, HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import {
  AUTHOR,
  builtinPacks,
  builtinRoles,
  NARRATOR,
  reachOf,
  roleOf,
  SWEEP,
  worksOf,
  WORLDKEEPER,
} from "../src/agents.ts"
import { registry } from "../src/atom.ts"
import { stepBack } from "../src/back.ts"
import { externalMcp } from "../src/external-mcp.ts"
import { Confirm } from "../src/controls.tsx"
import { chooseLocale, t } from "../src/i18n.ts"
import { agents, cards, hats, providers } from "../src/library.ts"
import { openSettings, pickedAtom, section } from "../src/settings-navigation.ts"
import { Settings } from "../src/settings.tsx"
import { AppToasts } from "../src/toast.tsx"
import { wide } from "../src/viewport.ts"
import { strayCorners } from "./corners.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { rolesHost, running } from "./fixtures.ts"
import { offAxis, overreach, pointerCursors, ragged } from "./reach.ts"
import { settingsRead } from "./settings-reads.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const relay = ProviderId.make("p")
const provider: Provider = {
  id: relay,
  name: "Relay",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
  models: [
    { id: ModelId.make("m-main"), capabilities: { prefill: false } },
    { id: ModelId.make("m-able"), capabilities: { prefill: true } },
    { id: ModelId.make("m-plain"), capabilities: { tools: false, structured: "json" } },
  ],
}
const pair = (model: string) => ({ provider: relay, model: ModelId.make(model) })
const hatList: Hat[] = [
  { id: HatId.make("hat-claude"), name: "Claude 续写", narrate: { tail: [{ role: "assistant", text: "好的，" }] } },
]
const studio = ExternalMcpId.make("studio")
/** The narrator's tasks on one model, the author's on two, the keeper with one of five set, and the rest with none. */
const author: AgentDelta = {
  works: {
    ...running(pair("m-main"), "chat", "compile", "sort").works,
    ...running(pair("m-able"), "review").works,
  },
}
const host = rolesHost(
  {
    [NARRATOR]: running(pair("m-main"), "narrate", "polish"),
    [WORLDKEEPER]: running(pair("m-main"), "lookup"),
    [AUTHOR]: { ...author, externalMcp: [{ serverId: studio, tools: ["dropped"] }] },
  },
  BUILTIN_AGENTS,
  PAGES,
  hatList,
)
registry.set(providers, [provider])
registry.set(hats, hatList)
registry.set(
  cards,
  [
    ["ferry", "渡口"],
    ["harbour", "雾港"],
  ].map(([id, title]) => ({ id: CardId.make(id), title, origin: { via: "file" } })),
)
registry.set(agents, host.list())
registry.set(externalMcp, [
  {
    id: studio,
    name: "Studio",
    url: "https://studio.example/mcp",
    off: ["mute"],
    listing: {
      at: 1,
      protocol: "2025-06-18",
      tools: [
        { name: "paint", title: "Paint a scene", inputSchema: {} },
        { name: "sketch", inputSchema: {} },
        { name: "mute", inputSchema: {} },
      ],
    },
  },
])
const told: string[] = []
let refuse = false
let withheld: Promise<Response> | undefined
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  if (path.includes("/instructions")) {
    told.push(decodeURIComponent(path))
    if (withheld) return withheld
  }
  if (method === "PUT" && refuse) return Response.json({ message: "refused" }, { status: 500 })
  if (/^\/(agents|receipts)/.test(path)) return host.answer(method, path, init?.body as string) ?? Response.json({})
  return (method === "GET" ? settingsRead(url) : undefined) ?? Response.json({})
})

const all = <T extends HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)]
const words = (sel: string) => all(sel).map((el) => el.textContent?.trim())
const named = (label: string) => all(".detail-card [aria-label]").find((el) => el.getAttribute("aria-label") === label)
const rosterRow = (name: string, nth = 0) =>
  all(".master-list .p-row").filter((el) => el.textContent?.trim() === name)[nth]
const heading = () => document.querySelector(".detail-card .detail-header h2")?.textContent
const pressed = async (el: HTMLElement | undefined | null, what: string) => {
  check(el?.getClientRects().length, `no ${what} on screen`)
  el?.click()
  await quiet()
}
/** A menu by its name: the open dialog's, else the page's. */
const triggerOf = (label: string) =>
  (dialog() ?? document).querySelector<HTMLButtonElement>(`button.select[aria-label="${label}"]`)
const reads = (label: string) => triggerOf(label)?.querySelector(".label")?.textContent
const menu = () => document.querySelector(".popup-list[data-open]")
const items = () => [...(menu()?.querySelectorAll<HTMLElement>(".item") ?? [])]
const choose = async (trigger: HTMLElement | null | undefined, label: string, option: string) => {
  trigger?.click()
  // a row says its detail after its name
  const at = () => items().find((el) => el.ariaLabel?.split(" · ")[0] === option)
  const offered = await until(at)
  check(
    offered,
    `"${option}" is on offer in ${label}: ${items()
      .map((el) => el.textContent)
      .join()}`,
  )
  at()?.click()
  await quiet()
}
const pick = (label: string, option: string) => choose(triggerOf(label), label, option)
/** Another of the role's tasks: side by side when there are two, else in a menu. */
const task = async (name: string) => {
  const side = all(".agent-task .seg-pill-item").find((el) => el.textContent === name)
  await (side ? pressed(side, `task ${name}`) : pick("任务", name))
}
const last = () => host.puts.at(-1)
/** What was last written to a task. */
const wrote = (work: string) => last()?.delta.works?.[work]
const says = () => JSON.stringify(last())
/** The marks by the model, each by what it says: `!` one the work fails without, `-` one the model lacks. */
const demands = () =>
  all(".agent-demands > [role=img]").map(
    (el) => `${el.ariaLabel}${"needed" in el.dataset ? "!" : ""}${"lacks" in el.dataset ? "-" : ""}`,
  )
const key = (name: string) =>
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))

// ───────── The page's lines and their dialogs ─────────
const dialog = () => document.querySelector<HTMLElement>(".modal")
const line = (name: string) =>
  all(".agent-stack :is(.agent-card, .agent-adds)").find((el) => el.querySelector(".agent-name")?.textContent === name)
/** What a card says stands behind it: how much, and which. */
const stands = (name: string) => line(name)?.querySelector(".agent-value")?.textContent
const shows = (name: string) =>
  [...(line(name)?.querySelectorAll(".tag, .agent-quiet") ?? [])].map((el) => el.textContent).join()
/** Tags cut through by their card's edge: one it has no room for is left out whole. */
const sliced = () =>
  all(".agent-held").flatMap((box) => {
    const { bottom } = box.getBoundingClientRect()
    return [...box.children].flatMap((el) => {
      const its = el.getBoundingClientRect()
      return its.top < bottom - 1 && its.bottom > bottom + 1 ? [el.textContent] : []
    })
  })
/** What opens a dialog stands side by side: a row of one size, which leaves no hole at its end. */
const abreast = (where: string) => {
  const rows = new Map<number, DOMRect[]>()
  const end = document.querySelector(".agent-stack")!.getBoundingClientRect().right
  for (const el of all(".agent-cards > *")) {
    const box = el.getBoundingClientRect()
    rows.set(box.top, [...(rows.get(box.top) ?? []), box])
  }
  const lines = [...rows.values()]
  const even = (boxes: readonly DOMRect[], side: "width" | "height") =>
    boxes.every((b) => Math.abs(b[side] - boxes[0][side]) <= 1)
  check(
    lines.every((row) => even(row, "width") && even(row, "height") && Math.abs(row.at(-1)!.right - end) <= 1),
    `${where}: its cards stand even: ${lines.map((row) => row.map((b) => `${b.width}x${b.height}`).join()).join("; ")}`,
  )
}
const opened = async (name: string) => {
  await pressed(line(name), `line ${name}`)
  check(await until(() => dialog()?.querySelector("h3")?.textContent === name), `${name} opens its dialog`)
}
const closed = async () => {
  key("Escape")
  check(await until(() => !dialog()), "Escape closes the dialog")
  await quiet()
}

const barred = () => {
  const reader = named(t("agents.readAll")) as HTMLButtonElement | undefined
  return !!reader?.disabled || reader?.ariaDisabled === "true"
}
/** The parts of the bar with their weights, on the page or in the dialog. */
const shares = (within = ".agent-shares") =>
  all(`${within} .token-bar > [data-part]`).map((el) => `${el.dataset["part"]}:${el.style.flexGrow}`)
const share = (part: string) =>
  Number(
    shares()
      .find((s) => s.startsWith(`${part}:`))
      ?.split(":")[1] ?? 0,
  )
/** The legend names each part of the bar, and their sum. */
const summed = (within?: string) => {
  const parts = shares(within).map((s) => Number(s.split(":")[1]))
  const legend = words(`${within ?? ".agent-shares"} .agent-legend li`)
  const total = t("agents.tokens", { n: parts.reduce((n, x) => n + x, 0).toLocaleString() })
  return parts.length > 0 && legend.length === parts.length && totals(within) === total
}
const totals = (within = ".agent-shares") => words(`${within} .agent-legend .total`).join()
/** Where everything on a role's page stands. */
const tops = () =>
  all(".agent-stack :is(.agent-plate, .general-group, .general-pref-row, .agent-line, .agent-card)").map(
    (el) => el.getBoundingClientRect().top,
  )
/** The narrator told nothing, then something, with the answer on its way between: nothing on its page moves. */
const steady = async () => {
  check(await until(() => totals() === t("agents.noTokens")), `the narrator writes from nothing: ${totals()}`)
  const before = tops()
  const moved = () => Math.max(...tops().map((top, i) => Math.abs(top - before[i])))
  const slow = Promise.withResolvers<Response>()
  withheld = slow.promise
  const picking = task("润色")
  check(await until(() => barred()), "its next task is on its way")
  check(tops().length === before.length && moved() < 1, `nothing moves while it is: ${moved()}`)
  slow.resolve(host.answer("GET", told.at(-1)!, undefined))
  await picking
  withheld = undefined
  check(await until(() => summed()), `polishing has instructions: ${shares().join()}`)
  check(tops().length === before.length && moved() < 1, `nor when they come: ${moved()}`)
  await task("叙事")
  check(await until(() => totals() === t("agents.noTokens")), "and back to nothing")
  check(barred() && shares().length === 0 && moved() < 1, `the track stands empty where it was: ${moved()}`)
}
/** What the prompt's dialog reads: its parts in order, and one part's words. */
const parts = () => all(".agent-told ol > li").map((el) => el.dataset["part"])
const said = (part: string) => words(`.agent-told ol > li[data-part="${part}"] .agent-text`).join("\n\n")
const reading = async () => {
  await pressed(named(t("agents.readAll")), "reading key")
  check(await until(() => parts().length), "what the role is told opens")
}

/** Words on the page joined by a separator: each fact has a place of its own. An accessible name may join them. */
const joined = () => {
  const walk = document.createTreeWalker(document.querySelector(".detail-card")!, NodeFilter.SHOW_TEXT)
  const found: string[] = []
  while (walk.nextNode()) {
    const { parentElement: at, textContent: text } = walk.currentNode
    if (text && at?.checkVisibility() && !at.closest(".sr-only") && / · |\d \/ \d/.test(text)) found.push(text)
  }
  return found
}
/** A dialog longer than its room scrolls: nothing in it is squeezed to fit. */
const squeezed = () =>
  all(".agent-dialog > *")
    .filter((el) => el.clientHeight > 1 && el.scrollHeight > el.clientHeight + 1) // a picker keeps a field of 1px
    .map((el) => `${el.className} ${el.scrollHeight} in ${el.clientHeight}`)
const plain = (where: string) => {
  for (const tag of sliced()) check(false, `${where} cuts a tag through: ${tag}`)
  for (const box of squeezed()) check(false, `${where} squeezes ${box}`)
  // what stands under a dialog is out of reach while it is open
  const root = dialog() ?? document
  for (const text of joined()) check(false, `${where} strings facts together: ${text}`)
  for (const corner of strayCorners()) check(false, `${where} nests a corner off its container's: ${corner}`)
  for (const stray of [...overreach(root), ...ragged(root), ...pointerCursors(root), ...offAxis()])
    check(false, `${where}: ${stray}`)
}

render(
  () => (
    <>
      <Settings />
      <Confirm />
      <AppToasts />
    </>
  ),
  document.getElementById("root")!,
)

const held = () => {
  for (const el of all(".agent-caption"))
    check(
      el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1,
      `a poster holds its words: ${el.textContent}, ${el.scrollWidth}x${el.scrollHeight} in ${el.clientWidth}x${el.clientHeight}`,
    )
}
const posters = () => words(".agent-poster-model").join()
const overview = async () => {
  check(heading() === t("settings.agents"), `with nothing picked the built-in roles show: ${heading()}`)
  check(
    words(".agent-poster-name").join() === "主笔,世界书记,创作搭档,杂务",
    `a poster a built-in role, a card's in the list alone: ${words(".agent-poster-name").join()}`,
  )
  check(posters() === "m-main,4 项未配置,2 个模型,未选择", `each says what its tasks run on: ${posters()}`)
  check(!document.querySelector(".agent-poster .tag"), "and wears no tag")
  const boxes = all(".agent-poster").map((el) => el.getBoundingClientRect())
  if (wide())
    for (const [i, el] of all(".agent-poster-model").entries()) {
      const [model, about] = [el, all(".agent-poster-about")[i]].map((x) => x.getBoundingClientRect())
      check(
        Math.abs(model.bottom - about.bottom) <= 1 && Math.abs(boxes[i].right - model.right - 16) <= 1,
        `the model stands in the poster's corner: ${model.right},${model.bottom} by ${about.bottom}`,
      )
    }
  check(
    boxes.every((b) => Math.abs(b.width - boxes[0].width) <= 1 && Math.abs(b.height - boxes[0].height) <= 1),
    `the posters are one size: ${boxes.map((b) => `${b.width}x${b.height}`).join()}`,
  )
  held()
  const prints = all(".agent-poster .agent-print").map((el) => el.getBoundingClientRect())
  const parts = prints.map((b, i) => (b.width * b.height) / (boxes[i].width * boxes[i].height))
  check(
    parts.every((x) => x > 0.5) && prints.every((b) => Math.abs(b.height - prints[0].height) <= 1),
    `each is mostly its print, all of one height: ${parts.map((x) => x.toFixed(2)).join()}`,
  )
  const scroll = document.querySelector<HTMLElement>(".agent-scroll")!
  const under = scroll.getBoundingClientRect().bottom - Math.max(...boxes.map((b) => b.bottom))
  check(
    scroll.scrollHeight <= scroll.clientHeight && under > 0 && under <= 33,
    `the posters end where the page does: ${under} under them, ${scroll.scrollHeight} in ${scroll.clientHeight}`,
  )
  plain("the overview")
  await pressed(document.querySelector<HTMLElement>(".detail-header .agent-decision"), "decision key")
  const decTab = [...document.querySelectorAll<HTMLElement>("[data-slot=segmented-control-item]")].find(
    (el) => el.textContent?.trim() === t("providers.decisionTab"),
  )
  check(
    registry.get(section) === "providers" && (decTab?.getAttribute("aria-checked") === "true" || !!heading()),
    "the decision model is set up under its provider",
  )
  openSettings("agents")
  await quiet()
}
const toOverview = async () => {
  registry.update(pickedAtom, (at) => ({ ...at, agents: "" }))
  await quiet()
}

/** Every line of a role's page in order. */
const lines = () => all(".agent-stack :is(.agent-name, .effort-name)").map((el) => el.textContent)
/** What each role's page has on it, opened on the first of its tasks: a chat and a title wear no template, and a card's
 *  role is told what its card says alone. */
const RUNS = ["模型", "思考强度", "系统提示词"]
const sweepRole = roleOf(host.list(), SWEEP)!
const LINES: Record<string, readonly string[]> = {
  [NARRATOR]: [...RUNS, "提示词模板", "附加指令", "内置工具"],
  [WORLDKEEPER]: [...RUNS, "提示词模板", "附加指令", "内置工具", "MCP 工具"],
  [AUTHOR]: [...RUNS, "附加指令", "内置工具", "MCP 工具", "Skills"],
  [SWEEP]: [...RUNS, "附加指令", ...(builtinPacks(sweepRole).length ? ["内置工具"] : [])],
}
/** How each role's tasks are picked: two side by side, more in a menu, one not at all. */
const TASKS: Record<string, string> = {
  [NARRATOR]: "叙事,润色",
  [WORLDKEEPER]: "menu",
  [AUTHOR]: "menu",
  [SWEEP]: worksOf(sweepRole).length > 2 ? "menu" : "命名对话,意象检测",
}
const tasks = () => (triggerOf("任务") ? "menu" : words(".agent-task .seg-pill-item").join())
const skeleton = async () => {
  for (const [id, want] of Object.entries(LINES)) {
    openSettings("agents", id)
    await quiet()
    check(await until(() => totals()), `${id}: its weights come`)
    check(lines().join() === want.join(), `${id} has the lines its task has a use for: ${lines().join()}`)
    check(tasks() === TASKS[id], `${id}: its tasks are picked at the top: ${tasks()}`)
    check(
      !!named(t("agents.models")) === (TASKS[id] !== ""),
      `${id}: one model for all of them where there are several`,
    )
    const box = document.querySelector<HTMLElement>(".agent-scroll")!
    check(box.scrollHeight <= box.clientHeight, `${id} fits its page: ${box.scrollHeight} in ${box.clientHeight}`)
    const stack = document.querySelector(".agent-stack")!.getBoundingClientRect()
    const crest = document.querySelector(".detail-header .agent-tile")!.getBoundingClientRect()
    check(Math.abs(stack.right - crest.right) <= 1, `${id} ends on the head's line: ${stack.right}, ${crest.right}`)
    abreast(id)
    plain(id)
  }
}

/** One model over many tasks: the tasks that have none, then every one, and the way back; a role's own page does its. */
const together = async () => {
  const keys = () => all<HTMLButtonElement>(".modal-foot .btn")
  const offers = () => keys().map((el) => `${el.textContent}${el.disabled ? "-" : ""}`)
  const open = async () => {
    await pressed(named("批量设置模型"), "batch key")
    check(await until(() => keys().length === 2), "one model for many tasks opens")
  }
  const before = JSON.stringify(host.list().map((r) => r.delta))
  await open()
  check(reads("模型") === "m-main", `the model most at hand is picked: ${reads("模型")}`)
  const fillCount = reachOf(builtinRoles(host.list()), "fill", pair("m-main"))
  const assignCount = reachOf(builtinRoles(host.list()), "assign", pair("m-main"))
  check(
    offers().join() === `${t("agents.fill", { n: fillCount })},${t("agents.assign", { n: assignCount })}`,
    `each says how many it changes: ${offers().join()}`,
  )
  plain("the models' dialog")
  await pressed(keys()[0], "fill key")
  check(await until(() => !dialog()), "it is done and gone")
  check(host.batches.join() === "2", `the roles with a task to fill are written at once: ${host.batches.join()}`)
  check(posters() === "m-main,m-main,2 个模型,m-main", `none is left without, and none set is changed: ${posters()}`)
  const undo = () => all(".app-toast button").find((el) => el.textContent === "撤销")
  await until(undo)
  await pressed(undo(), "the way back")
  check(await until(() => posters() === "m-main,4 项未配置,2 个模型,未选择"), `and back: ${posters()}`)
  check(JSON.stringify(host.list().map((r) => r.delta)) === before, "with every role as it was")
  openSettings("agents", WORLDKEEPER)
  await quiet()
  await open()
  await pick("模型", "m-able")
  check(offers().join() === "填入未配置任务（4）,统一设为此模型（5）", `a role's page does its own: ${offers().join()}`)
  await pressed(keys()[1], "assign key")
  check(await until(() => !dialog()), "it is done and gone")
  const models = Object.values(last()?.delta.works ?? {}).map((w) => w.model?.model)
  check(last()?.id === WORLDKEEPER && models.join() === "m-able,m-able,m-able,m-able,m-able", `over each: ${says()}`)
  check(!triggerOf("任务")?.querySelector(".tag.warn"), "assigning all tasks clears the task menu badge")
  check(!rosterRow("世界书记")?.querySelector(".dot.pending"), "and clears the unset indicator in the roster")
  await open()
  check(
    offers().join() === "填入未配置任务（0）-,统一设为此模型（0）-",
    `then there is nothing to do: ${offers().join()}`,
  )
  await closed()
  host.put(WORLDKEEPER, running(pair("m-main"), "lookup"))
  registry.set(agents, host.list())
  await toOverview()
}

const desktop = async () => {
  await overview()
  check(!document.querySelector(".master-list .p-mark"), "no built-in role is faulty at start")
  check(
    rosterRow("世界书记")?.querySelector(".dot.pending")?.getAttribute("aria-label") ===
      t("agents.unsetTasks", { n: 4 }) &&
      rosterRow("杂务")?.querySelector(".dot.pending")?.getAttribute("aria-label") ===
        t("agents.unsetTasks", { n: 3 }) &&
      !rosterRow("主笔")?.querySelector(".dot.pending") &&
      !rosterRow("创作搭档")?.querySelector(".dot.pending"),
    "roster marks non-faulty roles with unset tasks using a warning dot",
  )
  check(words(".master-list .p-row").length === 5, "overview plus the four built-in roles")
  await skeleton()
  await toOverview()
  await together()

  // clicking a partially configured poster opens directly on its first unset task with an attention badge and menu dots
  await pressed(
    all(".agent-poster").find((el) => el.textContent?.includes("世界书记")),
    "worldkeeper's poster",
  )
  check(
    heading() === "世界书记" && reads("任务") === "结算",
    `partially configured poster targets the first unset task: ${reads("任务")}`,
  )
  const taskBadge = () => triggerOf("任务")?.querySelector(".tag.warn")?.textContent
  check(
    taskBadge() === t("agents.attention", { n: 4 }) &&
      triggerOf("任务")?.dataset["tip"] === t("agents.attentionTip", { n: 4 }),
    `closed task menu shows attention badge and tooltip: ${taskBadge()}, ${triggerOf("任务")?.dataset["tip"]}`,
  )
  triggerOf("任务")?.click()
  check(await until(() => items().length === 5), "task menu opens all five tasks")
  const dotted = items()
    .filter((el) => "dot" in el.dataset && !!el.querySelector(".menu-dot"))
    .map((el) => `${el.querySelector(".text")?.textContent}:${el.querySelector(".detail")?.textContent}`)
  check(
    dotted.join() === "结算:未选择,选取笔记:未选择,整理笔记:未选择,小剧场:未选择",
    `every unset task including the active one has a dot and detail: ${dotted.join()}`,
  )
  key("Escape")
  await quiet()
  await pick("模型", "m-main")
  check(
    taskBadge() === t("agents.attention", { n: 3 }) &&
      rosterRow("世界书记")?.querySelector(".dot.pending")?.getAttribute("aria-label") ===
        t("agents.unsetTasks", { n: 3 }),
    `configuring a task updates the badge and roster indicator immediately: ${taskBadge()}`,
  )
  chooseLocale("en")
  await quiet()
  check(
    triggerOf("Task")?.querySelector(".tag.warn")?.textContent === t("agents.attention", { n: 3 }) &&
      triggerOf("Task")?.dataset["tip"] === t("agents.attentionTip", { n: 3 }) &&
      rosterRow("Worldkeeper")?.querySelector(".dot.pending")?.getAttribute("aria-label") ===
        t("agents.unsetTasks", { n: 3 }),
    "switching locale updates badge, tooltip, and roster dot label reactively",
  )
  chooseLocale("zh-CN")
  await quiet()
  await pick("模型", "未选择")
  await toOverview()

  // a poster and the list both open the role
  await pressed(
    all(".agent-poster").find((el) => el.textContent?.includes("主笔")),
    "narrator's poster",
  )
  check(heading() === "主笔" && rosterRow("主笔")?.ariaSelected === "true", `the poster opens the role: ${heading()}`)

  // the model is the task's own; what it lacks is said
  check(demands().join() === "当前模型已关闭预填-", `what the narration prefers of its model: ${demands().join()}`)
  check(!document.querySelector(".agent-model .warn"), "what it can do without is no warning")
  await pick("模型", "m-able")
  check(
    last()?.id === NARRATOR &&
      wrote("narrate")?.model?.model === "m-able" &&
      wrote("polish")?.model?.model === "m-main",
    `the model is the narration's alone: ${says()}`,
  )
  check(demands().join() === "预填", `a model that has it: ${demands().join()}`)
  await task("润色")
  check(
    reads("模型") === "m-main" && demands().join() === "当前模型已关闭预填-",
    `the polish has its: ${reads("模型")}`,
  )
  openSettings("agents", WORLDKEEPER, "record")
  await quiet()
  check(heading() === "世界书记" && reads("任务") === "结算", `a link opens the task it names: ${reads("任务")}`)
  check(reads("模型") === "未选择" && demands().length === 2, `one with no model says so: ${reads("模型")}`)
  await pick("模型", "m-plain")
  check(
    demands().join() === "当前模型不支持工具调用-,当前模型不支持结构化输出-",
    `the settling's own model, short of both: ${demands().join()}`,
  )
  check(
    wrote("record")?.model?.model === "m-plain" && wrote("lookup")?.model?.model === "m-main" && !host.of(SWEEP).works,
    `no other task and no other role moves with it: ${says()}`,
  )
  await pick("模型", "未选择")
  check(!wrote("record") && reads("模型") === "未选择", `and it can be taken off again: ${says()}`)
  await task("检索")

  // what it is told, weighed on the page by the task picked there
  const asked = () => told.at(-1)
  check(asked() === `/agents/${WORLDKEEPER}/instructions?work=lookup`, `what it is told is the server's: ${asked()}`)
  const seen = () => {
    const el = document.querySelector(".agent-shares .agent-legend")
    return !!el && getComputedStyle(el).opacity !== "0"
  }
  const lookup = shares().join()
  check(summed(), `the bar and its legend are the same parts: ${lookup}; ${words(".agent-tokens li").join()}`)
  await task("结算")
  check(asked()?.endsWith("work=record"), `another task is read for itself: ${asked()}`)
  check(await until(() => shares().join() !== lookup && summed()), `and weighs what it weighs: ${shares().join()}`)
  // another task's weights are gone when this one's are not there soon, and stay gone when they do not come
  const late = Promise.withResolvers<Response>()
  withheld = late.promise
  const picking = task("检索")
  check(await until(() => asked()?.endsWith("work=lookup") && !seen()), "a slow answer shows no other task's weights")
  check(barred(), "nor its text")
  late.resolve(Response.json({ message: "down" }, { status: 500 }))
  await picking
  check(
    await until(() => document.querySelector(".agent-shares .warn")?.textContent === t("common.loadFailed")),
    "a failure is said",
  )
  check(!shares().length && !totals() && barred(), "and still shows no other task's")
  withheld = undefined
  await task("结算")
  check(await until(() => summed() && seen() && !barred()), "a task that answers is read again")

  // the whole of it in a dialog, part by part; its task is the page's
  await reading()
  check(parts().join() === "builtin" && said("builtin").length > 100, `its built-in part is there: ${parts().join()}`)
  const inside = () => dialog()?.querySelector<HTMLElement>(".modal-body button.select")
  check(summed(".agent-told"), `with its weight: ${shares(".agent-told").join()}`)
  plain("the prompt's dialog")
  const settling = said("builtin")
  await choose(inside(), "the dialog's tasks", "检索")
  check(await until(() => parts().length && said("builtin") !== settling), "the dialog reads another task")
  await closed()
  check(reads("任务") === "检索" && shares().join() === lookup, `and the page follows it: ${shares().join()}`)

  // the harness's own tools, a pack a task
  check(
    stands("内置工具") === "3" && shows("内置工具") === "检索工具,结算工具,笔记工具",
    `the packs that are on: ${stands("内置工具")}, ${shows("内置工具")}`,
  )
  await opened("内置工具")
  check(
    words(".agent-pack .agent-name").join() === "检索工具,结算工具,笔记工具,小剧场工具",
    `the packs, without the servers' tools: ${words(".agent-pack .agent-name").join()}`,
  )
  check(
    words(".agent-pack:first-child .tag").join() === "设定,历史,笔记,状态,沙盒,判定",
    `and what a pack reaches: ${words(".agent-pack:first-child .tag").join()}`,
  )
  plain("the packs' dialog")
  await pressed(named("检索工具"), "recall switch")
  check(last()?.delta.packs?.["recall"] === false, `a pack is turned off: ${says()}`)
  check(
    stands("内置工具") === "2" && shows("内置工具") === "结算工具,笔记工具",
    `and leaves the page: ${stands("内置工具")}, ${shows("内置工具")}`,
  )
  await pressed(named("检索工具"), "recall switch")
  check(!last()?.delta.packs, `and back to the default leaves nothing: ${says()}`)
  await closed()

  // the narration's template, against its model and against how it writes
  openSettings("agents", NARRATOR, "narrate")
  await quiet()
  await pick("模型", "m-main")
  await steady()
  check(stands("内置工具") === "" && shows("内置工具") === "未启用", `no pack is on: ${shows("内置工具")}`)
  await pick("提示词模板", "Claude 续写")
  check(wrote("narrate")?.hat === hatList[0].id && !wrote("polish")?.hat, `its template: ${says()}`)
  const warned = () => all(".agent-hat > .warn").length
  const marked = () => !!rosterRow("主笔")?.querySelector(".p-mark")
  check(warned() === 1 && marked(), "a template the model refuses is said, and marked in the list")
  check(
    await until(() => shares().length === 1 && share("hat") > 0 && !barred()),
    `a narrator told only by its template has its weight: ${shares().join()}`,
  )
  await reading()
  check(parts().join() === "hat" && said("hat") === "好的，", `and its text to read: ${said("hat")}`)
  await closed()
  await task("润色")
  check(reads("提示词模板") === "无模板" && warned() === 0, `the polish wears none: ${reads("提示词模板")}`)
  await pick("提示词模板", "Claude 续写")
  check(warned() === 0, "and wearing it sends no part of it that the model refuses")
  await pick("提示词模板", "无模板")
  await task("叙事")
  const research = async () => {
    await opened("内置工具")
    await pressed(named("叙事工具"), "research switch")
    await closed()
  }
  await research()
  check(warned() === 0 && !marked(), "written between tool calls, the template goes without what the model refuses")
  check(demands()[0] === "工具调用!", `and tools are asked of the model: ${demands().join()}`)
  await research()

  // thinking effort: unset until set, one write a press, and unset again
  const slider = () => document.querySelector<HTMLElement>(".effort-slider")
  check(slider()?.dataset["unset"] === "", "the effort is unset")
  let sent = host.puts.length
  await pressed(all(".effort-tick").at(-1), "effort level")
  check(host.puts.length === sent + 1 && wrote("narrate")?.effort === "max", `one press, one write: ${says()}`)
  await task("润色")
  check(slider()?.dataset["unset"] === "", "another task's effort is its own")
  await task("叙事")
  const thumb = document.querySelector<HTMLElement>(".effort-slider input, .effort-slider [role=slider]")
  thumb?.focus()
  for (const type of ["keydown", "keyup"]) {
    thumb?.dispatchEvent(new KeyboardEvent(type, { key: "ArrowLeft", bubbles: true, cancelable: true }))
    await quiet()
  }
  check(host.puts.length === sent + 2 && wrote("narrate")?.effort === "high", `a key steps it once: ${says()}`)
  await pressed(document.querySelector<HTMLElement>(".effort-reset"), "effort reset")
  check(wrote("narrate")?.effort === undefined && slider()?.dataset["unset"] === "", `and it is unset again: ${says()}`)
  openSettings("agents", SWEEP)
  await quiet()
  const economy = () => slider()?.parentElement?.textContent?.includes("最低强度")
  check(economy(), "Sweep starts at minimum effort")
  await pressed(all(".effort-tick").at(-2), "Sweep effort")
  check(last()?.id === SWEEP && wrote("title")?.effort === "high", `Sweep overrides its minimum: ${says()}`)
  await pressed(document.querySelector<HTMLElement>(".effort-reset"), "Sweep effort reset")
  check(last()?.id === SWEEP && !wrote("title") && economy(), "Sweep returns to minimum effort")

  // the author: what it cannot go without, the skills it carries, and what the player adds
  openSettings("agents", AUTHOR)
  await quiet()
  check(demands()[0] === "工具调用!", `a conversation needs tools: ${demands().join()}`)
  const lacking = () => !!rosterRow("创作搭档")?.querySelector(".p-mark")
  check(!lacking(), "a need its model answers leaves the row plain")
  await pick("模型", "m-plain")
  check(
    demands()[0] === "当前模型不支持工具调用!-" &&
      lacking() &&
      !rosterRow("创作搭档")?.querySelector(".dot.pending") &&
      triggerOf("任务")?.querySelector(".tag.warn")?.textContent === t("agents.attention", { n: 1 }),
    `one it does not is marked in the list and task menu: ${demands().join()}`,
  )
  check(
    words(".agent-model .warn").join() === t("agents.refused.tools"),
    `and said under the model, a preference it lacks is not: ${words(".agent-model .warn").join()}`,
  )
  await pick("模型", "m-main")
  check(!lacking() && wrote("chat")?.model?.model === "m-main", `and one that does clears it: ${says()}`)
  check(stands("内置工具") === "1", `a pack it always has counts: ${stands("内置工具")}`)
  await opened("内置工具")
  check(
    words(".agent-pack .agent-line").join() === "工作台工具必需" && !dialog()?.querySelector(".switch"),
    `and is listed with nothing to turn: ${words(".agent-pack .agent-line").join()}`,
  )
  await closed()

  const mode = (page: string, option: string) =>
    [...(named(page)?.querySelectorAll<HTMLElement>(".seg-pill-item") ?? [])].find((el) => el.textContent === option)
  const chosen = (page: string) => named(page)?.querySelector(".seg-pill-item[data-checked]")?.textContent
  const pointers = share("knowledge")
  check(pointers > 0 && stands("Skills") === "8", `the skills it carries: ${pointers}, ${stands("Skills")}`)
  await opened("Skills")
  check(
    chosen("回合流程") === "按需" && mode("回合流程", "按需")?.dataset["tip"] === t("agents.modeTip.onDemand"),
    `a skill says how it is carried: ${chosen("回合流程")}`,
  )
  plain("the skills' dialog")
  await pressed(mode("制卡指南", "关闭"), "card guide's off")
  check(last()?.delta.knowledge?.["skill/card-author"] === "off", `a skill is left out: ${says()}`)
  check(
    stands("Skills") === "7" && !shows("Skills").includes("制卡指南"),
    `and out of the card: ${stands("Skills")}, ${shows("Skills")}`,
  )
  await pressed(mode("回合流程", "常驻"), "turn pipeline's always")
  check(last()?.delta.knowledge?.["handbook/runtime"] === "always", `another is always carried: ${says()}`)
  check(shows("Skills").startsWith("回合流程,"), `what is always carried is named first: ${shows("Skills")}`)
  check(await until(() => share("knowledge") > pointers + 1000), `its weight is in the bar: ${shares().join()}`)
  await closed()

  check(stands("附加指令") === "未设置", `nothing is added: ${stands("附加指令")}`)
  await opened("附加指令")
  sent = host.puts.length
  const yours = dialog()!.querySelector<HTMLTextAreaElement>("textarea")!
  yours.focus()
  yours.value = "用玩家的语言回答。"
  yours.dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  const draft = share("additions")
  check(
    host.puts.length === sent && draft > 0 && stands("附加指令") === "用玩家的语言回答。",
    `typing counts at once and writes nothing: ${shares().join()}, ${stands("附加指令")}`,
  )
  plain("the additions' dialog")
  await closed()
  check(
    host.puts.length === sent + 1 && wrote("chat")?.userAdditions === "用玩家的语言回答。",
    `leaving writes it once: ${says()}`,
  )
  await task("编译卡片")
  check(stands("附加指令") === "未设置", `another task is told none of it: ${stands("附加指令")}`)
  await pressed(all(".effort-tick").at(-1), "compiling's effort")
  check(wrote("compile")?.effort === "max" && !!wrote("chat")?.userAdditions, `nor takes it away: ${says()}`)
  await task("对话")
  check(await until(() => !barred() && share("additions") === draft), `at the weight it was typed: ${shares().join()}`)
  await reading()
  check(
    await until(() => parts().join() === "builtin,knowledge,additions"),
    `the whole of what it is told, in its order: ${parts().join()}`,
  )
  check(said("additions").includes("用玩家的语言回答。") && said("knowledge").includes("# "), "each part in full")
  await closed()

  // outside tools, granted by name: one turned off cannot be, one that is gone can only be taken back
  check(
    stands("MCP 工具") === "1" && shows("MCP 工具") === "Studio",
    `the tools it may call, and whose: ${stands("MCP 工具")}, ${shows("MCP 工具")}`,
  )
  await opened("MCP 工具")
  plain("the servers' dialog")
  const tools = () => JSON.stringify(last()?.delta.externalMcp?.map((m) => m.tools))
  const toolSwitch = (name: string) => named(`Studio · ${name}`) as HTMLButtonElement | undefined
  check(
    toolSwitch("mute")?.disabled || toolSwitch("mute")?.ariaDisabled === "true",
    "a tool that is off is not on offer",
  )
  await pressed(toolSwitch("Paint a scene · paint"), "paint switch")
  check(tools() === '[["dropped","paint"]]', `one tool is granted: ${tools()}`)
  await pressed(toolSwitch("dropped"), "dropped tool's switch")
  check(tools() === '[["paint"]]' && !toolSwitch("dropped"), `one the server no longer has is taken back: ${tools()}`)
  await pressed(named("Studio · 全部授权"), "grant all")
  check(tools() === '[["paint","sketch"]]', `all at once is those on offer: ${tools()}`)
  check(stands("MCP 工具") === "2", `and counted on the page: ${stands("MCP 工具")}`)
  await pressed(named("Studio · 全部收回"), "revoke all")
  check(
    !last()?.delta.externalMcp && stands("MCP 工具") === "" && shows("MCP 工具") === "未授权",
    `and none leaves nothing: ${says()}, ${shows("MCP 工具")}`,
  )
  await closed()
  const servers = registry.get(externalMcp)
  registry.set(externalMcp, [])
  await opened("MCP 工具")
  check(words(".modal .modal-body").join() === t("externalMcp.add"), "with no server there is one thing to do")
  await pressed(dialog()?.querySelector<HTMLElement>(".modal-body .btn"), "key to add a server")
  check(registry.get(section) === "mcp" && !dialog(), "which leads to the servers, the dialog left behind")
  registry.set(externalMcp, servers)
  openSettings("agents", AUTHOR)
  await quiet()

  // a refused write is said and leaves the setting as it stands
  refuse = true
  await opened("Skills")
  await pressed(mode("回合流程", "关闭"), "turn pipeline's off")
  check(await until(() => document.querySelector(".app-toast")), "a refused write is said")
  check(await until(() => chosen("回合流程") === "常驻"), `the skill's mode stands: ${chosen("回合流程")}`)
  refuse = false
  await closed()

  // back to the defaults, a task at a time or the whole role, the models kept
  const reset = async (label: string) => {
    await pressed(named(label), `${label} key`)
    const yes = () => all("[data-agent-confirm]").find((el) => el.textContent?.trim() === label)
    await until(yes)
    await pressed(yes(), "confirmation")
  }
  await reset("恢复当前任务")
  check(
    JSON.stringify(wrote("chat")) === JSON.stringify({ model: pair("m-main") }) &&
      wrote("compile")?.effort === "max" &&
      last()?.delta.knowledge?.["handbook/runtime"] === "always",
    `a task's reset is its own: ${says()}`,
  )
  check(!named("恢复当前任务") && !!named("恢复角色配置"), "nothing is left to reset on it, and more on the role")
  await reset("恢复角色配置")
  check(
    Object.keys(last()?.delta ?? {}).join() === "works" &&
      Object.values(last()?.delta.works ?? {}).every((w) => Object.keys(w).join() === "model"),
    `the role's keeps every task's model and nothing else: ${says()}`,
  )
  check(!named("恢复角色配置"), "nothing is left to reset")

  // models of two providers: a rail beside the list, opened on the provider of the pick
  registry.set(providers, [
    provider,
    { ...provider, id: ProviderId.make("q"), name: "Other", models: [{ id: ModelId.make("x/m-main") }] },
  ])
  openSettings("agents", NARRATOR, "polish")
  await quiet()
  const rows = () =>
    items()
      .map((el) => el.getAttribute("aria-label"))
      .join()
  const railed = () => menu()?.querySelector('.menu-rail [aria-checked="true"] .p-name')?.textContent
  triggerOf("模型")?.click()
  check(
    (await until(() => rows() === "未选择,m-able,m-main,m-plain")) && railed() === "Relay",
    `the menu opens on its provider, got ${railed()}: ${rows()}`,
  )
  key("ArrowLeft")
  check(
    document.activeElement?.querySelector(".p-name")?.textContent === "Relay",
    "left steps from the list to the rail",
  )
  key("ArrowUp")
  check(
    await until(() => rows() === "未选择,m-main" && railed() === "Other"),
    `up the rail, got ${railed()}: ${rows()}`,
  )
  key("ArrowRight")
  await quiet()
  check(
    document.activeElement?.getAttribute("role") === "option" && railed() === "Other",
    "right steps from the rail to the list, the provider kept",
  )
  key("ArrowDown") // past the row that takes the model off
  key("Enter")
  await quiet()
  check(wrote("polish")?.model?.provider === "q", `a pick under another provider is that provider's: ${says()}`)
  registry.set(providers, [provider])

  // a model that is gone, and the names in English
  host.put(NARRATOR, running(pair("gone-model"), "narrate"))
  registry.set(agents, host.list())
  openSettings("agents", NARRATOR, "narrate")
  await quiet()
  check(
    reads("模型") === "gone-model" && triggerOf("模型")?.querySelector(".tag.warn")?.textContent === "已移除",
    `a model no longer there is named and marked: ${triggerOf("模型")?.textContent}`,
  )
  chooseLocale("en")
  openSettings("agents", AUTHOR)
  await quiet()
  check(heading() === "Tavern Author" && !!rosterRow("Worldkeeper"), `the names follow the language: ${heading()}`)
  plain("a role in English")
  await toOverview()
  plain("the overview in English")
  held()
  chooseLocale("zh-CN")
  await quiet()
}

const phone = async () => {
  const at = () => document.querySelector<HTMLElement>(".settings")?.dataset["pane"]
  check(at() === "list" && !document.querySelector(".detail-card")?.getClientRects().length, `the list first: ${at()}`)
  const pages = {
    主笔: NARRATOR,
    世界书记: WORLDKEEPER,
    创作搭档: AUTHOR,
    杂务: SWEEP,
  }
  for (const [name, id] of Object.entries(pages)) {
    await pressed(rosterRow(name), `row ${name}`)
    check(at() === "detail" && heading() === name, `${name} has the page: ${at()}, ${heading()}`)
    check(lines().join() === LINES[id].join(), `${name} has its lines: ${lines().join()}`)
    const box = document.querySelector<HTMLElement>(".agent-scroll")!
    check(
      box.scrollWidth <= box.clientWidth,
      `${name}: nothing leaves the page: ${box.scrollWidth} in ${box.clientWidth}`,
    )
    const print = document.querySelector(".agent-plate")!.getBoundingClientRect()
    const cards = all(".agent-stack > :not(.agent-plate)").map((el) => el.getBoundingClientRect())
    const under = box.getBoundingClientRect().bottom - Math.max(...cards.map((b) => b.bottom))
    check(
      print.height >= 56 && cards.every((b) => b.top >= print.bottom),
      `${name}: its print opens the page, over all that is pressed: ${print.height}`,
    )
    check(
      box.scrollHeight <= box.clientHeight && under > 0 && under <= 17,
      `${name}: which ends at the page's foot, all of it in sight: ${under} under it, ${box.scrollHeight} in ${box.clientHeight}`,
    )
    abreast(name)
    plain(name)
    if (name === "主笔") await steady()
    await pressed(document.querySelector<HTMLElement>(".detail-header .icon"), "way back")
    check(at() === "list", `${name}: back to the list: ${at()}`)
  }
  await pressed(rosterRow(t("agents.all")), "overview's row")
  check(at() === "detail", "the built-in roles at once are a page too")
  await overview()
  // the longer words of English on the narrower screen
  chooseLocale("en")
  await pressed(rosterRow(t("agents.all")), "overview's row in English")
  plain("the overview in English")
  held()
  openSettings("agents", AUTHOR)
  await quiet()
  plain("a role in English")
  chooseLocale("zh-CN")
  await quiet()
  check(at() === "detail" && heading() === "创作搭档", "a link goes straight to the role")
  await pressed(named(t("agents.models")), "batch key")
  plain("the models' dialog")
  await closed()
  await reading()
  plain("the prompt's dialog")
  await closed()
  for (const name of ["内置工具", "Skills", "附加指令"]) {
    await opened(name)
    plain(`${name}'s dialog`)
    const box = dialog()!.getBoundingClientRect()
    check(box.left >= 0 && box.right <= innerWidth, `${name} fits the phone: ${box.left} to ${box.right}`)
    stepBack()
    check(await until(() => !dialog()), `the system's back closes ${name}`)
    await quiet()
    check(at() === "detail" && heading() === "创作搭档", `and leaves the role where it was: ${at()}`)
  }
  await opened("MCP 工具")
  plain("the servers' dialog")
  await pressed(named("Studio · Paint a scene · paint"), "paint switch")
  check(last()?.delta.externalMcp?.[0].tools.includes("paint"), `a tool is granted by a tap: ${says()}`)

  // a link out of a role leads back to it, from a record and from a list, and from a record picked there
  const arrow = () => all(".settings .icon").find((el) => el.getClientRects().length && el.closest("header"))
  const back = async () => pressed(arrow(), "way back")
  const home = () => registry.get(section) === "agents" && at() === "detail" && heading() === "创作搭档" && !dialog()
  await pressed(named(t("agents.openServer", { name: "Studio" })), "server key")
  check(
    registry.get(section) === "mcp" && at() === "detail" && !dialog(),
    "a server opens from the role it is granted to, the dialog left behind",
  )
  check(arrow()?.ariaLabel === t("common.back"), `the way back is not to a list: ${arrow()?.ariaLabel}`)
  await back()
  check(home(), `and leads back to the role: ${registry.get(section)}, ${at()}, ${heading()}`)
  stepBack()
  await quiet()
  check(at() === "list" && registry.get(section) === "agents", "from there it is the list, as before")
  openSettings("agents", NARRATOR)
  await quiet()
  await pick("提示词模板", "Claude 续写")
  await pressed(named(t("agents.openHat")), "template key")
  check(registry.get(section) === "templates" && at() === "detail", "a template opens from the role wearing it")
  stepBack()
  await quiet()
  check(registry.get(section) === "agents" && heading() === "主笔", "the system's back leads to the role too")
}

const run = async () => {
  openSettings("agents")
  await quiet()
  await (wide() ? desktop() : phone())
}

fixture.run(run, { snapshot: () => host.puts })
