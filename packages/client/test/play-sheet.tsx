import { CardId, HatId, ModelId, NodeId, PersonaId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The reader's play sheet on a phone (#223) in a real browser (test/ui.ts), over a stand-in server: the strip's names
// are a key with a name of its own and the Inspector is off the strip; the sheet's head names card and story in full;
// a model and a template pick write the narrator's role (#380), each keeping the other; a story that narrates nothing
// disables the template and keeps it; a running turn holds the menus and the persona only;
// the persona picker rises over the sheet and leaves it open after a pick, and a system back closes the picker alone;
// every way to a page closes the sheet. The headless window is 800px wide: a phone to the shell (under 72rem), though
// its fine pointer keeps the menus' lists as popovers rather than bottom sheets.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { standingPlan } from "@effect-tavern/runtime/src/plan.ts"
import { cardView } from "@effect-tavern/runtime/src/session.ts"
import { mountBack } from "../src/back.ts"
import { t } from "../src/i18n.ts"
import { Shell } from "../src/shell.tsx"
import { activeOf, page, tabs, type Tabs } from "../src/tab-state.ts"
import { card } from "../src/card-view.ts"
import { NARRATOR } from "../src/agents.ts"
import { agents, cards, hats, personas, providers, stories } from "../src/library.ts"
import { log, openStreams } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import type { StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { createBrowserFixture } from "./fixture-runner.ts"
import { makeStoryRow, rolesHost, timelineNode } from "./fixtures.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

const fixture = createBrowserFixture()
const { check } = fixture

const CARD = "long-card"
const CARD_TITLE = "雾港旧事：一张名字很长很长的角色卡"
const STORY_TITLE = "第三夜，灯塔下那个没有名字的访客"
const provider: Provider = {
  id: ProviderId.make("p"),
  name: "Relay",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
  models: [
    { id: ModelId.make("m-main"), capabilities: { prefill: false } },
    { id: ModelId.make("m-narrate") },
    { id: ModelId.make("m-notools"), capabilities: { tools: false } },
  ],
}
const hatList: Hat[] = [
  { id: HatId.make("hat-claude"), name: "Claude 续写", narrate: { tail: [{ role: "assistant", text: "好的，" }] } },
  // tool handshakes in the review slots alone: a conflict on a model without tools only where review runs
  { id: HatId.make("hat-review"), name: "复核握手", review: { head: [{ role: "tool", toolName: "ack", text: "ok" }] } },
]
let storyRow: StoryRow = makeStoryRow({
  id: StoryId.make(10),
  card: CardId.make(CARD),
  title: STORY_TITLE,
  updated: Date.now(),
  turns: 1,
})
const readerTabs = (): Tabs => ({
  list: [{ chat: null, id: 1, story: StoryId.make(10), card: CardId.make(CARD), page: "reader", under: [] }],
  active: 1,
})
const { meta, ...view } = cardView(
  {
    id: CardId.make(CARD),
    title: CARD_TITLE,
    fiction: [],
    greetings: [],
    lore: [],
    guard: [],
  },
  {},
)
let personaChoice: "follow" | "none" | "picked" = "follow"
const viewOf = () => ({
  ...meta,
  ...view,
  origin: { via: "file" },
  local: { id: "local", name: CARD, card: CARD, mediaAgents: ["companion:illustrator"] },
  pack: null,
  persona: storyRow.persona,
  plan: standingPlan({ story: storyRow.policy ?? undefined }),
  personaChoice,
  cardPersonaLabel: "灯塔守夜人",
  follows: null,
})
registry.set(providers, [provider])
registry.set(hats, hatList)
registry.set(personas, [{ id: "persona-a", name: "阿青", text: "港口的信差" }] as never)
registry.set(cards, [{ ...meta, title: CARD_TITLE, origin: { via: "file" } }])
registry.set(stories, { current: StoryId.make(10), stories: [storyRow] })
registry.set(card, viewOf() as never)
registry.set(log, L.of({ nodes: [timelineNode(1, null, "正文")], head: NodeId.make(1) }) as never)
registry.set(tabs, readerTabs())
/** The narrator's other task, set apart from the narration: nothing here reaches it. */
const polish = { model: { provider: ProviderId.make("p"), model: ModelId.make("m-main") }, effort: "low" } as const
const host = rolesHost({
  [NARRATOR]: {
    works: { narrate: { model: { provider: ProviderId.make("p"), model: ModelId.make("m-main") } }, polish },
  },
})
registry.set(agents, host.list())

const wrote = () => host.puts.at(-1)
/** The narration as it was last written: the one task this sheet sets. */
const narration = () => wrote()?.delta.works?.["narrate"]
const kept = () => JSON.stringify(wrote()?.delta.works?.["polish"]) === JSON.stringify(polish)
const requests: string[] = []
globalThis.fetch = tracked(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  const method = init?.method ?? "GET"
  const path = url.replace(/^.*\/api/, "")
  const body = typeof init?.body === "string" ? init.body : ""
  requests.push(`${method} ${path}`)
  const role = host.answer(method, path, body)
  if (role) return role
  if (method === "PATCH" && path === "/stories/10") {
    const update = JSON.parse(body) as
      | Pick<StoryRow, "policy">
      | Pick<StoryRow, "mediaAgents">
      | { follow?: true; persona?: string | null }
    if ("policy" in update) {
      storyRow = { ...storyRow, policy: update.policy }
      return Response.json({ story: storyRow })
    }
    if ("mediaAgents" in update) {
      storyRow = { ...storyRow, mediaAgents: update.mediaAgents }
      return Response.json({ story: storyRow })
    }
    const { follow, persona } = update
    personaChoice = follow ? "follow" : persona ? "picked" : "none"
    storyRow = { ...storyRow, persona: persona == null ? null : PersonaId.make(persona) }
    return Response.json({ story: storyRow })
  }
  if (method === "GET" && path === "/card") return Response.json(viewOf())
  // the settings page's own reads when 全部设置 opens it: what the sheet was showing
  if (method === "GET" && path === "/providers") return Response.json([provider])
  if (method === "GET" && path === "/hats") return Response.json(hatList)
  if (method === "GET" && path === "/nodes") return Response.json({ nodes: [timelineNode(1, null, "正文")], head: 1 })
  if (method === "GET" && path === "/turn") return new Response(null, { status: 204 })
  if (path.endsWith("/models/names")) return Response.json({ version: "", names: {} })
  return Response.json([])
})

const agent = createAgent()
render(() => <Shell>{null}</Shell>, document.getElementById("root")!)

const sheet = () => document.querySelector<HTMLElement>(".sheet.fit")
const picker = () => document.querySelector<HTMLElement>(".picker")
const crumb = () => document.querySelector<HTMLButtonElement>(".strip button.crumb")
const triggerOf = (label: string) =>
  document.querySelector<HTMLButtonElement>(`.play button.select[aria-label="${label}"]`)
const triggerText = (label: string) => triggerOf(label)?.querySelector(".label")?.textContent?.trim()
const button = (text: string) =>
  [...(sheet()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (b) => b.textContent?.trim() === text || b.getAttribute("aria-label") === text,
  )
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".play-row")]
const personaRow = () => rows()[0]
const pick = async (label: string, optionText: string) => {
  const trigger = triggerOf(label)
  check(trigger, `no menu named ${label} in the sheet`)
  if (!trigger) return
  trigger.click()
  const items = () => {
    const id = trigger.getAttribute("aria-controls")
    const root = (id && document.getElementById(id)) || document.querySelector(".popup-list[data-open]")
    return [...(root?.querySelectorAll<HTMLElement>(".item") ?? [])]
  }
  const found = await until(() => items().find((el) => el.textContent?.trim() === optionText))
  check(
    found,
    `option "${optionText}" did not appear under ${label} (got ${items()
      .map((e) => e.textContent)
      .join(", ")})`,
  )
  items()
    .find((el) => el.textContent?.trim() === optionText)
    ?.click()
  await quiet()
}
const openSheet = async () => {
  crumb()?.click()
  return until(() => sheet()?.hasAttribute("data-open"))
}
const closed = () => until(() => !sheet())
const backToReader = async () => {
  registry.set(tabs, readerTabs())
  await quiet()
}

const run = async () => {
  await quiet()

  // the strip: the names are the sheet's key, named for what it opens; Timeline stays, the Inspector is the sheet's
  const key = crumb()
  check(key, "the reader's strip has no names key")
  const name = key?.getAttribute("aria-label") ?? ""
  check(
    name === t("play.open", { card: CARD_TITLE, story: STORY_TITLE }) && name !== `${CARD_TITLE} › ${STORY_TITLE}`,
    `the names key says what it opens: ${name}`,
  )
  check(key?.getAttribute("aria-haspopup") === "dialog", "the names key advertises a dialog")
  check(
    !document.querySelector(`.strip button[aria-label="${t("side.inspector")}"]`),
    "the phone strip holds no Inspector key",
  )
  check(document.querySelector(`.strip button[aria-label="${t("common.timeline")}"]`), "the strip keeps Timeline")

  // the sheet: its head names card and story in full
  check(await openSheet(), "the names key opens the play sheet")
  await quiet()
  const head = sheet()?.querySelector("h2")?.textContent ?? ""
  check(head.includes(CARD_TITLE) && head.includes(STORY_TITLE), `the sheet's head carries both names: ${head}`)
  // `closed` is no control: it lists what a folded section holds
  for (const e of agent.snapshot().filter((x) => !x.offPage && x.component !== "closed"))
    check(e.label, `${e.component} ${e.ref} has no name`)

  // who illustrates and voices this story: the card's choice until it has its own, none being one
  const [illustrator, voice] = [t("agents.illustrator"), t("agents.voice")]
  const mount = (who: string) => button(`${t("readings.media")} · ${who}`)
  const reset = () => button(`${t("readings.media")} · ${t("policy.reset")}`)
  const mounted = () => [illustrator, voice].filter((who) => mount(who)?.ariaPressed === "true").join()
  const own = () => JSON.stringify(storyRow.mediaAgents)
  check(mounted() === illustrator && !reset(), `the story begins with the card's: ${mounted()}`)
  mount(voice)?.click()
  check(await until(() => own() === '["companion:illustrator","companion:voice"]'), `both are its own now: ${own()}`)
  await quiet()
  check(mounted() === [illustrator, voice].join() && reset(), `and say so: ${mounted()}`)
  mount(voice)?.click()
  await until(() => own() === '["companion:illustrator"]')
  await quiet()
  mount(illustrator)?.click()
  check(await until(() => own() === "[]"), `none is kept as none: ${own()}`)
  await quiet()
  check(!mounted() && reset(), "with the card's a key away")
  reset()?.click()
  check(await until(() => own() === "null" && mounted() === illustrator), `which gives the card's back: ${mounted()}`)
  await quiet()
  check(
    button(`${t("readings.media")} · ${illustrator} · ${t("readings.noModel")}`),
    "one mounted without a model says so beside it",
  )

  // what this story runs with no model is one folded line, each a way to its setting
  const folded = () => document.querySelector<HTMLButtonElement>(".play-unset > button")
  check(folded()?.ariaExpanded === "false", "what has no model is folded away")
  folded()?.click()
  const lacking = () => [...document.querySelectorAll<HTMLElement>(".play-unset li button")]
  check(await until(() => lacking().some((el) => el.offsetParent)), "and opens into the tasks")
  check(
    folded()?.textContent === t("agents.unsetTasks", { n: lacking().length }) &&
      lacking().some((el) => el.textContent?.includes(illustrator)),
    `counted and named: ${lacking()
      .map((el) => el.textContent)
      .join()}`,
  )
  check(sheet()!.scrollWidth <= sheet()!.clientWidth, "nothing leaves the sheet sideways")
  folded()?.click()
  await quiet()

  // the narrator's model, through the agent bridge and by a click; the sheet stays
  const model = t("play.model")
  const hat = t("play.hat")
  const viaAgent = await agent.act({ steps: [{ ref: model, action: "setValue", args: ["m-narrate"] }] })
  await quiet()
  check(viaAgent.ok, `the narrator's model through the agent bridge: ${viaAgent.error?.message}`)
  const says = () => JSON.stringify(wrote())
  check(
    wrote()?.id === NARRATOR && narration()?.model?.model === "m-narrate" && kept(),
    `叙事模型 writes narrate alone: ${says()}`,
  )
  await pick(model, "m-main")
  check(narration()?.model?.model === "m-main", `a click on 叙事模型 writes it: ${says()}`)
  check(sheet()?.hasAttribute("data-open"), "a pick leaves the sheet open")
  await pick(hat, "Claude 续写")
  check(
    JSON.stringify(narration()?.hat) === '"hat-claude"' && narration()?.model?.model === "m-main" && kept(),
    `叙事模板 writes the narration's template beside its model, and the polish keeps its own: ${says()}`,
  )

  const narrates = async (policy: StoryRow["policy"]) => {
    storyRow = { ...storyRow, policy }
    registry.set(stories, { current: storyRow.id, stories: [storyRow] })
    await quiet()
  }
  await narrates({ narrate: false })
  check(triggerOf(hat)?.disabled, "a story that narrates nothing disables the template before the card view refreshes")
  check(
    !triggerOf(model)?.disabled && triggerText(hat) === "Claude 续写",
    "and keeps it, with the model still on offer",
  )
  await narrates(null)
  check(!triggerOf(hat)?.disabled, "narration back on wakes the template")
  await pick(hat, t("settings.noHat"))
  check(narration()?.model?.model === "m-main" && !narration()?.hat && kept(), `无模板 takes it off: ${says()}`)

  registry.set(agents, rolesHost().list())
  await quiet()
  check(triggerText(model) === t("settings.unset"), `with no model the menu says so: ${triggerText(model)}`)
  registry.set(agents, host.list())
  await quiet()

  // a turn in flight: the menus and the persona are held, the rest is not
  registry.set(openStreams, 1)
  await quiet()
  check(triggerOf(model)?.disabled, "running: the model menu is held")
  check(triggerOf(hat)?.disabled, "running: the template menu is held")
  check(personaRow()?.disabled, "running: the persona row is held")
  check(rows()[1]?.disabled === false, "running: 写作 stays")
  for (const k of [t("side.promptTree"), t("side.inspector"), t("play.allSettings")])
    check(button(k)?.disabled === false, `running: ${k} stays`)
  check(crumb()?.disabled === false, "running: the names key stays")
  const held = agent.snapshot().find((e) => e.label === model)
  check(
    held?.disabled && held.actions.length === 0,
    `running: the agent sees the model menu held: ${JSON.stringify(held)}`,
  )
  registry.set(openStreams, 0)
  await quiet()

  // the persona picker rises over the sheet; a pick returns to it
  personaRow()?.click()
  check(await until(() => picker()), "the persona row opens the picker")
  await quiet()
  check(sheet()?.hasAttribute("data-open"), "the sheet stays under the picker")
  const option = [...document.querySelectorAll<HTMLElement>('.picker [data-slot="listbox-item"]')].find((el) =>
    el.textContent?.includes("阿青"),
  )
  option?.click()
  check(await until(() => !picker()), "a persona pick closes the picker")
  await quiet()
  check(sheet()?.hasAttribute("data-open"), "after a persona pick the sheet is still open")
  check(requests.includes("PATCH /stories/10"), `the pick is written to the story: ${requests.join(", ")}`)
  check(
    document.querySelector(".play-row .val")?.textContent === "阿青",
    `the persona row names the pick: ${document.querySelector(".play-row .val")?.textContent}`,
  )

  const optionNamed = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('.picker [role="option"]')].find(
      (el) => el.querySelector(".name")?.textContent === name,
    )
  for (const [previous, choice, label] of [
    ["阿青", "不用人设", "不用人设"],
    ["不用人设", "跟随默认人设", "灯塔守夜人"],
  ]) {
    personaRow()?.click()
    check(await until(() => optionNamed(choice)), "the story offers " + choice)
    check(
      optionNamed("跟随默认人设")?.querySelector(".bio")?.textContent === "灯塔守夜人",
      "the current card default appears before picking",
    )
    check(optionNamed(previous)?.getAttribute("aria-selected") === "true", "the story marks " + previous)
    optionNamed(choice)!.click()
    check(
      await until(() => !picker() && personaRow()?.querySelector(".val")?.textContent === label),
      "the story applies " + choice,
    )
  }
  const activeView = registry.get(card)!
  registry.update(personas, (p) => [...p, { id: PersonaId.make("persona-b"), name: "李四", text: "" }])
  for (const [saved, currentDefault, selected] of [
    [null, "persona-a", "不用人设"],
    ["persona-a", "persona-b", "阿青"],
  ] as const) {
    registry.set(card, {
      ...activeView,
      cardPersonaLabel: undefined,
      personaChoice: "follow",
      persona: saved === null ? null : PersonaId.make(saved),
      follows: currentDefault,
    })
    personaRow()?.click()
    check(
      await until(() => optionNamed(selected)?.getAttribute("aria-selected") === "true"),
      "a stale snapshot marks " + selected,
    )
    check(
      optionNamed("跟随默认人设")?.getAttribute("aria-selected") !== "true",
      "a changed default requires a new pick",
    )
    check(
      optionNamed("跟随默认人设")?.querySelector(".bio")?.textContent ===
        (currentDefault === "persona-a" ? "阿青" : "李四"),
      "follow previews the current default",
    )
    optionNamed("跟随默认人设")!.click()
    await quiet()
  }
  // a system back with the picker over the sheet closes the picker alone (back.ts), then the sheet; the sheet was
  // opened by a touch, which a headless page never has (no entry is pushed before one)
  const unmountBack = mountBack()
  touch()
  await quiet()
  personaRow()?.click()
  check(await until(() => picker()), "the picker opens again")
  check(
    await until(() => (history.state as { back?: number } | null)?.back === 2),
    `two layers hold two back entries: ${JSON.stringify(history.state)}`,
  )
  history.back()
  check(await until(() => !picker()), "a back closes the picker")
  await quiet()
  check(sheet()?.hasAttribute("data-open"), "a back with the picker open leaves the sheet open")
  history.back()
  check(await closed(), "a second back closes the sheet")
  await quiet()
  check(registry.get(page) === "reader", `the backs stay in the reader: ${JSON.stringify(registry.get(page))}`)
  unmountBack()

  // every way to a page closes the sheet
  const jumps: [what: string, press: () => void, landed: () => boolean][] = [
    [t("side.writing"), () => rows()[1]?.click(), () => registry.get(page) === "writing"],
    [t("side.promptTree"), () => button(t("side.promptTree"))?.click(), () => registry.get(page) === "prompt-tree"],
    [
      t("side.inspector"),
      () => button(t("side.inspector"))?.click(),
      () => JSON.stringify(registry.get(page)) === JSON.stringify({ inspect: 1 }),
    ],
    [t("play.allSettings"), () => button(t("play.allSettings"))?.click(), () => registry.get(page) === "settings"],
    [
      "a companion with no model",
      () => button(`${t("readings.media")} · ${t("agents.illustrator")} · ${t("readings.noModel")}`)?.click(),
      () => registry.get(page) === "settings",
    ],
    [
      t("side.managePersonas"),
      () => {
        personaRow()?.click()
        void until(() => picker()).then(() =>
          [...document.querySelectorAll<HTMLButtonElement>(".sheet button")]
            .find((b) => b.textContent?.trim() === t("side.managePersonas"))
            ?.click(),
        )
      },
      () => registry.get(page) === "settings" && !picker(),
    ],
  ]
  for (const [what, press, landed] of jumps) {
    check(await openSheet(), `the sheet opens again before ${what}`)
    await quiet()
    press()
    check(await until(landed), `${what} opens its page (${JSON.stringify(registry.get(page))})`)
    check(await closed(), `${what} closes the sheet`)
    await backToReader()
  }
  check(activeOf(registry.get(tabs)).page === "reader", "back in the reader")
}

fixture.run(run, { endpoint: "/", snapshot: () => host.puts })
