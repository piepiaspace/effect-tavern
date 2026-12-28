// The settings page's Agent section (#380) in a real browser (test/ui.ts), over the runtime's own roles and a stand-in
// server: every role at once, each with the model it runs on; one role's settings beside what it is told; each setting
// written to that role alone; and what a model or a template cannot do said where it is chosen. On a phone the list, the
// role and the way back.
import { render } from "@solidjs/web"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { type AgentDefinition, BUILTIN_AGENTS, cardAgents } from "@effect-tavern/runtime/src/agents/index.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { CardId, HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { AUTHOR, NARRATOR, SWEEP, WORLDKEEPER } from "../src/agents.ts"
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
import { rolesHost } from "./fixtures.ts"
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
const arbiter: AgentDefinition = {
  id: "arbiter",
  name: "裁判",
  description: "裁定船客与摆渡人的争议",
  follows: WORLDKEEPER,
  model: { needs: ["structured"], prefers: [], cost: "balanced" },
  permission: "readonly",
  knowledge: [],
  capabilities: [],
  works: {
    product: {
      prompt: {
        parts: [
          { kind: "literal", text: "Settle the dispute.", role: "system", zone: "static" },
          { kind: "input", slot: "task" },
        ],
      },
      packs: [],
      completion: { kind: "json" },
      cadence: "oneshot",
      budget: {},
    },
  },
}
const ARBITER = "card:ferry:arbiter"
/** Another card's role of the same name, whose pack opens a loop. */
const judge: AgentDefinition = {
  ...arbiter,
  capabilities: [
    {
      id: "evidence",
      label: "核对公开事实",
      enabled: "default",
      capabilities: [{ kind: "history" }, { kind: "state" }],
    },
  ],
  works: {
    product: {
      ...arbiter.works.product,
      packs: ["evidence"],
      completion: { kind: "json", exploration: { maxSteps: 40 } },
    },
  },
}
const JUDGE = "card:harbour:arbiter"
const hatList: Hat[] = [
  { id: HatId.make("hat-claude"), name: "Claude 续写", narrate: { tail: [{ role: "assistant", text: "好的，" }] } },
]
const studio = ExternalMcpId.make("studio")
const host = rolesHost(
  {
    [NARRATOR]: { model: pair("m-main") },
    [AUTHOR]: { externalMcp: [{ serverId: studio, tools: ["dropped"] }] },
  },
  [...BUILTIN_AGENTS, ...cardAgents("ferry", [arbiter]), ...cardAgents("harbour", [judge])],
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
  if (path.startsWith("/agents")) return host.answer(method, path, init?.body as string) ?? Response.json({})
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
const triggerOf = (label: string) => document.querySelector<HTMLButtonElement>(`button.select[aria-label="${label}"]`)
const reads = (label: string) => triggerOf(label)?.querySelector(".label")?.textContent
const menu = () => document.querySelector(".popup-list[data-open]")
const items = () => [...(menu()?.querySelectorAll<HTMLElement>(".item") ?? [])]
const pick = async (label: string, option: string) => {
  triggerOf(label)?.click()
  const at = () => items().find((el) => el.textContent?.trim() === option)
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
const last = () => host.puts.at(-1)
const says = () => JSON.stringify(last())
const demands = () => all(".agent-demands li").map((el) => `${el.textContent?.trim()}:${el.dataset["met"]}`)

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

const overview = async () => {
  check(heading() === t("settings.agents"), `with nothing picked every role shows: ${heading()}`)
  check(
    words(".agent-poster-name").join() === "主笔,世界书记,创作搭档,杂务,裁判,裁判",
    `a poster a role, a card's own by its name: ${words(".agent-poster-name").join()}`,
  )
  check(
    all(".agent-poster-model").every((el) => el.textContent?.trim() === "m-main"),
    "each names the model it runs on",
  )
  check(
    words(".agent-poster-follow").join() === "跟随主笔,跟随主笔,跟随世界书记,跟随世界书记,跟随世界书记",
    `and the role it has it from: ${words(".agent-poster-follow").join()}`,
  )
  check(
    words(".agent-poster-card").join() === "渡口,雾港",
    `two roles of one name are told apart by their cards: ${words(".agent-poster-card").join()}`,
  )
  check(
    words(".agent-poster-steps").join() === t("agents.steps", { n: 40 }),
    `a card's loop is told before its role is opened: ${words(".agent-poster-steps").join()}`,
  )
  await pressed(document.querySelector<HTMLElement>(".agent-decision"), "decision row")
  check(registry.get(section) === "providers" && !!heading(), "the decision model is set up under its provider")
  openSettings("agents")
  await quiet()
}

const desktop = async () => {
  await overview()
  check(words(".master-list .agent-group").join() === "渡口,雾港", "a card's roles stand under its name")

  // a poster and the list both open the role; its settings stand beside what it is told
  await pressed(
    all(".agent-poster").find((el) => el.textContent?.includes("主笔")),
    "narrator's poster",
  )
  check(heading() === "主笔" && rosterRow("主笔")?.ariaSelected === "true", `the poster opens the role: ${heading()}`)
  const [runs, prompt] = all(".agent-column").map((el) => el.getBoundingClientRect())
  check(
    runs.right <= prompt.left && Math.abs(runs.top - prompt.top) < 1,
    `its two columns stand side by side: ${runs.right}, ${prompt.left}, ${document.querySelector(".agent-scroll")?.clientWidth} wide`,
  )

  // the model: the followers move with it; what it lacks is said
  check(demands().join() === "最好有预填:false", `what the narrator prefers of its model: ${demands().join()}`)
  check(!!document.querySelector(".agent-hint"), "and what it does without it")
  await pick("模型", "m-able")
  check(last()?.id === NARRATOR && last()?.delta.model?.model === "m-able", `the model is the role's own: ${says()}`)
  check(demands().join() === "最好有预填:true" && !document.querySelector(".agent-hint"), "a model that has it")
  openSettings("agents", WORLDKEEPER)
  await quiet()
  check(heading() === "世界书记", `a link opens the role it names: ${heading()}`)
  check(reads("模型") === "跟随主笔（m-able）", `a follower names what it follows: ${reads("模型")}`)
  await pick("模型", "m-plain")
  check(
    demands().join() === "最好有工具调用:false,最好有结构化输出:false",
    `the keeper's own model, short of both: ${demands().join()}`,
  )
  check(host.list().find((r) => r.definition.id === SWEEP)?.model?.model === "m-plain", "Sweep follows it there")
  await pick("模型", "跟随主笔（m-able）")
  check(!last()?.delta.model, `and back to following: ${says()}`)

  check(words(".agent-hint").includes(t("agents.externalUnasked")), "lookup's tools are said to run unasked")

  // the instructions, by the work they are for
  const asked = () => told.at(-1)
  check(asked() === `/agents/${WORLDKEEPER}/instructions?work=lookup`, `what it is told is the server's: ${asked()}`)
  await pick("工作", "结算")
  check(asked()?.endsWith("work=record"), `another piece of work is read for itself: ${asked()}`)
  check((document.querySelector(".agent-builtin")?.textContent?.length ?? 0) > 100, "its built-in instructions show")
  // another work's words are gone as soon as it is not the one shown, and stay gone when the new ones do not come
  const builtin = () => document.querySelector(".agent-builtin")
  const readKey = () => named("查看完整指令") as HTMLButtonElement | undefined
  const barred = () => readKey()?.disabled || readKey()?.ariaDisabled === "true"
  const late = Promise.withResolvers<Response>()
  withheld = late.promise
  const picking = pick("工作", "检索")
  check(await until(() => asked()?.endsWith("work=lookup") && !builtin()), "while it loads no other work's words show")
  check(barred() && !document.querySelector(".token-bar"), "nor its weight, nor its whole text")
  late.resolve(Response.json({ message: "down" }, { status: 500 }))
  await picking
  check(
    await until(() => document.querySelector(".agent-column .warn")?.textContent === t("common.loadFailed")),
    "a failure is said",
  )
  check(!builtin() && barred(), "and still shows no other work's words")
  withheld = undefined
  await pick("工作", "结算")
  check(await until(() => builtin() && !barred()), "a work that answers is read again")
  await pressed(named("检索时逐步查证"), "recall switch")
  check(last()?.delta.packs?.["recall"] === false, `a pack is turned off: ${says()}`)
  await pressed(named("检索时逐步查证"), "recall switch")
  check(!last()?.delta.packs, `and back to the default leaves nothing: ${says()}`)

  // the narrator's template, against its model and against how it writes
  openSettings("agents", NARRATOR)
  await quiet()
  await pick("模型", "m-main")
  await pick("提示词模板", "Claude 续写")
  check(JSON.stringify(last()?.delta.hat) === '{"kind":"use","id":"hat-claude"}', `its template: ${says()}`)
  const warned = () => all(".agent-part > .warn").length
  const marked = () => !!rosterRow("主笔")?.querySelector(".p-mark")
  check(warned() === 1 && marked(), "a template the model refuses is said, and marked in the list")
  const bar = () => all(".token-bar > [data-part]").map((el) => el.dataset["part"])
  check(
    await until(() => bar().join() === "hat"),
    `a narrator told only by its template has its weight: ${bar().join()}`,
  )
  check(
    document.querySelector<HTMLElement>('.token-bar > [data-part="hat"]')!.getBoundingClientRect().width > 0 &&
      !barred(),
    "which is drawn, with the key to read it open",
  )
  await pressed(named("查看完整指令"), "full instructions key")
  check(await until(() => document.querySelector(".agent-text")?.textContent === "好的，"), "and its text to read")
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  )
  await until(() => !document.querySelector(".agent-text"))
  await quiet()
  await pressed(named("写作时查阅资料"), "research switch")
  check(warned() === 0 && !marked(), "written between tool calls, the template goes without what the model refuses")
  check(demands()[0] === "最好有工具调用:true", `and tools are asked of the model: ${demands().join()}`)
  await pressed(named("写作时查阅资料"), "research switch")

  // thinking effort: unset until set, one write a press, and unset again
  const slider = () => document.querySelector<HTMLElement>(".effort-slider")
  check(slider()?.dataset["unset"] === "", "the effort is unset")
  let sent = host.puts.length
  await pressed(all(".effort-tick").at(-1), "effort level")
  check(host.puts.length === sent + 1 && last()?.delta.effort === "max", `one press, one write: ${says()}`)
  const thumb = document.querySelector<HTMLElement>(".effort-slider input, .effort-slider [role=slider]")
  thumb?.focus()
  for (const type of ["keydown", "keyup"]) {
    thumb?.dispatchEvent(new KeyboardEvent(type, { key: "ArrowLeft", bubbles: true, cancelable: true }))
    await quiet()
  }
  check(host.puts.length === sent + 2 && last()?.delta.effort === "high", `a key steps it once: ${says()}`)
  await pressed(document.querySelector<HTMLElement>(".effort-reset"), "effort reset")
  check(last()?.delta.effort === undefined && slider()?.dataset["unset"] === "", `and it is unset again: ${says()}`)
  openSettings("agents", SWEEP)
  await quiet()
  const economy = () => slider()?.parentElement?.textContent?.includes("自动取最低可用强度")
  check(economy() && !named("权限"), "Sweep starts at minimum effort and cannot edit settings")
  await pressed(all(".effort-tick").at(-2), "Sweep effort")
  check(last()?.id === SWEEP && last()?.delta.effort === "high", `Sweep overrides its minimum: ${says()}`)
  await pressed(document.querySelector<HTMLElement>(".effort-reset"), "Sweep effort reset")
  check(last()?.id === SWEEP && last()?.delta.effort === undefined && economy(), "Sweep returns to minimum effort")

  // the author: how far it goes unasked, the handbook it carries, what the player adds
  openSettings("agents", AUTHOR)
  await quiet()
  check(demands()[0] === "需要工具调用:true", `a conversation needs tools: ${demands().join()}`)
  const lacking = () => !!rosterRow("创作搭档")?.querySelector(".p-mark")
  check(!lacking(), "a need its model answers leaves the row plain")
  await pick("模型", "m-plain")
  check(
    demands()[0] === "需要工具调用:false" && lacking(),
    `one it does not is marked in the list: ${demands().join()}`,
  )
  await pick("模型", "跟随主笔（m-main）")
  check(!lacking() && !last()?.delta.model, `and following again clears it: ${says()}`)
  const reach = () => all(".agent-reach > div").map((el) => el.dataset["verdict"])
  check(reach().join() === "allow,ask,ask", `the workspace tier: ${reach().join()}`)
  const tier = (name: string) =>
    [...(named("权限")?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])].find((el) => el.textContent === name)
  await pressed(tier("只读"), "read-only tier")
  check(last()?.delta.permission === "readonly" && reach().join() === "ask,deny,deny", `read only: ${says()}`)
  const parts = () => all(".token-bar > [data-part]").map((el) => el.dataset["part"])
  const share = () =>
    Number(document.querySelector<HTMLElement>('.token-bar > [data-part="knowledge"]')?.style.flexGrow)
  const pointers = share()
  await pick("回合流程", "常驻")
  check(last()?.delta.knowledge?.["handbook/runtime"] === "always", `a page always carried: ${says()}`)
  check(await until(() => share() > pointers + 1000), `its weight is in the bar: ${pointers} to ${share()}`)
  const yours = () => document.querySelector<HTMLTextAreaElement>(".agent-yours")!
  sent = host.puts.length
  yours().focus()
  yours().value = "用玩家的语言回答。"
  yours().dispatchEvent(new InputEvent("input", { bubbles: true }))
  await quiet()
  check(host.puts.length === sent && parts().includes("additions"), "typing counts at once and writes nothing")
  yours().dispatchEvent(new Event("change", { bubbles: true }))
  yours().blur()
  await quiet()
  check(
    host.puts.length === sent + 1 && last()?.delta.userAdditions === "用玩家的语言回答。",
    `leaving the box writes it once: ${says()}`,
  )
  await pressed(named("查看完整指令"), "full instructions key")
  const whole = await until(() => document.querySelector(".agent-text")?.textContent)
  const text = document.querySelector(".agent-text")?.textContent ?? ""
  check(whole && text.includes("用玩家的语言回答。") && text.includes("# "), "the whole of what it is told can be read")
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  )
  await until(() => !document.querySelector(".agent-text"))
  await quiet()

  // outside tools, granted by name: one turned off cannot be, one that is gone can only be taken back
  const tools = () => JSON.stringify(last()?.delta.externalMcp?.map((m) => m.tools))
  const toolSwitch = (name: string) => named(`Studio · ${name}`) as HTMLButtonElement | undefined
  check(
    toolSwitch("mute")?.disabled || toolSwitch("mute")?.ariaDisabled === "true",
    "a tool that is off is not on offer",
  )
  await pressed(toolSwitch("Paint a scene · paint"), "paint switch")
  check(!words(".agent-hint").includes(t("agents.externalUnasked")), "a conversation's are not")
  check(tools() === '[["dropped","paint"]]', `one tool is granted: ${tools()}`)
  await pressed(toolSwitch("dropped"), "dropped tool's switch")
  check(tools() === '[["paint"]]' && !toolSwitch("dropped"), `one the server no longer has is taken back: ${tools()}`)
  await pressed(named("Studio · 全部授权"), "grant all")
  check(tools() === '[["paint","sketch"]]', `all at once is those on offer: ${tools()}`)
  await pressed(named("Studio · 全部收回"), "revoke all")
  check(!last()?.delta.externalMcp, `and none leaves nothing: ${says()}`)

  // a refused write is said and leaves the setting as it stands
  refuse = true
  await pick("回合流程", "关闭")
  check(await until(() => document.querySelector(".app-toast")), "a refused write is said")
  check(reads("回合流程") === "常驻", `the page's mode stands: ${reads("回合流程")}`)
  refuse = false

  // back to the defaults, its model kept
  await pick("模型", "m-able")
  await pressed(named("恢复默认设置"), "reset key")
  await pressed(
    all("[data-agent-confirm]").find((el) => el.textContent?.trim() === "恢复默认设置"),
    "confirmation",
  )
  check(JSON.stringify(last()?.delta) === JSON.stringify({ model: pair("m-able") }), `reset keeps the model: ${says()}`)
  check(!named("恢复默认设置"), "nothing is left to reset")

  // models of two providers: a rail beside the list, opened on the provider of the pick, or of the model followed
  registry.set(providers, [
    provider,
    { ...provider, id: ProviderId.make("q"), name: "Other", models: [{ id: ModelId.make("x/m-main") }] },
  ])
  openSettings("agents", NARRATOR)
  await quiet()
  const rows = () =>
    items()
      .map((el) => el.getAttribute("aria-label"))
      .join()
  const railed = () => menu()?.querySelector('.menu-rail [aria-checked="true"] .p-name')?.textContent
  const key = (name: string) =>
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))
  triggerOf("模型")?.click()
  check(
    (await until(() => rows() === "m-main,m-able,m-plain")) && railed() === "Relay",
    `the menu opens on its provider, got ${railed()}: ${rows()}`,
  )
  key("ArrowLeft")
  check(
    document.activeElement?.querySelector(".p-name")?.textContent === "Relay",
    "left steps from the list to the rail",
  )
  key("ArrowDown")
  check(await until(() => rows() === "m-main" && railed() === "Other"), `down the rail, got ${railed()}: ${rows()}`)
  key("ArrowRight")
  await quiet()
  check(
    document.activeElement?.getAttribute("role") === "option" && railed() === "Other",
    "right steps from the rail to the list, the provider kept",
  )
  key("Enter")
  await quiet()
  check(last()?.delta.model?.provider === "q", `a pick under another provider is that provider's: ${says()}`)
  openSettings("agents", WORLDKEEPER)
  await quiet()
  triggerOf("模型")?.click()
  check(
    (await until(() => rows() === "跟随主笔（m-main）,m-main")) && railed() === "Other",
    `a role that follows opens on the provider it follows to, got ${railed()}: ${rows()}`,
  )
  key("Escape")
  check(await until(() => !menu()), "Escape closes the menu")
  registry.set(providers, [provider])

  // a model that is gone, a card's role, and the names in English
  host.put(NARRATOR, { model: pair("gone-model") })
  registry.set(agents, host.list())
  openSettings("agents", NARRATOR)
  await quiet()
  check(
    reads("模型") === "gone-model" && triggerOf("模型")?.querySelector(".tag.warn")?.textContent === "已移除",
    `a model no longer there is named and marked: ${triggerOf("模型")?.textContent}`,
  )
  openSettings("agents", ARBITER)
  await quiet()
  check(
    heading() === "裁判" && words(".agent-demands li").join() === "需要结构化输出",
    "a card's role says what it needs",
  )
  check(
    !triggerOf("提示词模板") && !named("权限") && !document.querySelector(".agent-yours, .agent-server"),
    "and has only the settings it has a use for",
  )
  check(document.querySelector(".agent-builtin")?.textContent === "Settle the dispute.", "with the card's instructions")
  const from = () => document.querySelector(".detail-header .text-footnote")?.textContent
  check(from()?.startsWith("渡口 · ") && !document.querySelector(".agent-steps"), `and the card it is of: ${from()}`)
  openSettings("agents", JUDGE)
  await quiet()
  check(heading() === "裁判" && from()?.startsWith("雾港 · "), `the other card's is the other: ${from()}`)
  check(
    words(".agent-steps").join() === t("agents.steps", { n: 40 }) && !!named("核对公开事实"),
    `the requests its card declares stand by the switch: ${words(".agent-steps").join()}`,
  )
  check(!named("恢复默认设置"), "and as the card made it there is nothing to reset")
  await pressed(named("核对公开事实"), "evidence switch")
  check(last()?.id === JUDGE && last()?.delta.packs?.["evidence"] === false, `the player turns it off: ${says()}`)
  openSettings("agents")
  registry.update(pickedAtom, (at) => ({ ...at, agents: "" }))
  await quiet()
  check(!document.querySelector(".agent-poster-steps"), "and with it off no loop is told")
  chooseLocale("en")
  openSettings("agents", AUTHOR)
  await quiet()
  check(heading() === "Tavern Author" && !!rosterRow("Worldkeeper"), `the names follow the language: ${heading()}`)
  chooseLocale("zh-CN")
  registry.update(pickedAtom, (at) => ({ ...at, agents: "" }))
  await quiet()
}

const phone = async () => {
  const at = () => document.querySelector<HTMLElement>(".settings")?.dataset["pane"]
  check(at() === "list" && !document.querySelector(".detail-card")?.getClientRects().length, `the list first: ${at()}`)
  for (const name of ["主笔", "世界书记", "创作搭档", "杂务", "裁判"]) {
    await pressed(rosterRow(name), `row ${name}`)
    check(at() === "detail" && heading() === name, `${name} has the page: ${at()}, ${heading()}`)
    const [runs, prompt] = all(".agent-column").map((el) => el.getBoundingClientRect())
    check(prompt.top >= runs.bottom && Math.abs(runs.left - prompt.left) < 1, `${name}: one column under the other`)
    const box = document.querySelector<HTMLElement>(".agent-scroll")!
    check(
      box.scrollWidth <= box.clientWidth,
      `${name}: nothing leaves the page: ${box.scrollWidth} in ${box.clientWidth}`,
    )
    for (const corner of strayCorners()) check(false, `${name} nests a corner off its container's: ${corner}`)
    await pressed(document.querySelector<HTMLElement>(".detail-header .icon"), "way back")
    check(at() === "list", `${name}: back to the list: ${at()}`)
  }
  await pressed(rosterRow(t("agents.all")), "every role's row")
  check(at() === "detail", "every role at once is a page too")
  await overview()
  openSettings("agents", AUTHOR)
  await quiet()
  check(at() === "detail" && heading() === "创作搭档", "a link goes straight to the role")
  await pressed(named("Studio · Paint a scene · paint"), "paint switch")
  check(last()?.delta.externalMcp?.[0].tools.includes("paint"), `a tool is granted by a tap: ${says()}`)

  // a link out of a role leads back to it, from a record and from a list, and from a record picked there
  const arrow = () => all(".settings .icon").find((el) => el.getClientRects().length && el.closest("header"))
  const back = async () => pressed(arrow(), "way back")
  const home = () => registry.get(section) === "agents" && at() === "detail" && heading() === "创作搭档"
  await pressed(named(t("agents.openServer", { name: "Studio" })), "server key")
  check(registry.get(section) === "mcp" && at() === "detail", "a server opens from the role it is granted to")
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
