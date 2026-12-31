// Agent beside what it is asked about (#370), in the whole App over a real library and a scripted model
// (companion-host.ts): a story's failed turn becomes a conversation in one step, which starts its own analysis only on
// a connection that can answer; the way back finds the story's tab, or opens one; the assistant's questions are
// answered from the keyboard; a page laid over the conversation gives its place back; and beside the workshop the
// conversation is a column on a wide screen, a drawer on a narrow one, and reads the card as it stands on the desk. A
// conversation's own failed turn is looked into the same way as a story's.
import { render } from "@solidjs/web"
import { snapshotHash } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { CardId, ModelId, ProviderId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { flush } from "solid-js"
import { App } from "../src/App.tsx"
import { registry } from "../src/atom.ts"
import { openImportCard } from "../src/cards.tsx"
import { box as chatBox, editBox } from "../src/chat-box.ts"
import { newChat } from "../src/chat-pages.ts"
import { draftSettings, setDraftSettings } from "../src/chat-lines.ts"
import { held, running } from "../src/chat-state.ts"
import { composition, updateComposition } from "../src/composition.ts"
import { t } from "../src/i18n.ts"
import { cards } from "../src/library.ts"
import { preloadPages } from "../src/page-chunks.ts"
import { boot, editCard, openStory } from "../src/pages.ts"
import { req } from "../src/route.ts"
import { openSettings, section } from "../src/settings-navigation.ts"
import { activeOf, draftKeyOf, page, tabs } from "../src/tab-state.ts"
import { remove, select } from "../src/tabs.ts"
import { log } from "../src/turn-state.ts"
import type { Script } from "./companion-host.ts"
import { carrying, middleOf } from "./drag.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { pngOf } from "./png.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

const FERRY = CardId.make("ferry")
const RELAYED = { provider: ProviderId.make("relay"), model: ModelId.make("ferryman") }
const one = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<E>(selector)
const all = (selector: string) => document.querySelectorAll<HTMLElement>(selector)
const keyed = (label: string, within = "body") =>
  [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find(
    (b) => b.checkVisibility() && (b.textContent?.trim() === label || b.getAttribute("aria-label") === label),
  )
const box = (selector: string) => one(selector)!.getBoundingClientRect()
const press = (key: string) =>
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  el.value = value
  el.dispatchEvent(new InputEvent("input", { bubbles: true }))
}
const tool = (name: string, input: unknown) => ({ text: "", toolCalls: [{ name, input, id: name }] })
const QUESTIONS = {
  items: [
    {
      id: "next",
      question: "接下来怎么办？",
      options: [
        { id: "retry", label: "重试一次", description: "上游过载，过一会儿通常就好。", recommended: true },
        { id: "switch", label: "换一个模型" },
      ],
    },
    {
      id: "check",
      question: "还想一起查什么？",
      multiSelect: true,
      options: [
        { id: "hat", label: "模板" },
        { id: "pack", label: "写作包" },
        { id: "card", label: "角色卡" },
      ],
    },
  ],
}
const LANTERN = {
  id: "lantern",
  title: "守灯人",
  fiction: [{ id: "keeper", text: "她守着灯。" }],
  greetings: [],
  lore: [],
  guard: [],
}
/** A card with a world to try: a lamp lit once, and the storyline that waits for it. */
const LAMP = {
  id: "lamp",
  title: "灯铺",
  fiction: [{ id: "keeper", text: "掌柜在擦一盏铜灯。" }],
  greetings: [{ text: "铺子里只点着一盏灯。" }],
  lore: [],
  guard: [],
  state: {
    schema: { type: "object", properties: { n: { type: "integer", minimum: 0, maximum: 3 } }, required: ["n"] },
    initial: { n: 0 },
  },
  logic: "export function act(s) { return { state: { n: Math.min(3, s.n + 1) }, events: ['lit'] } }",
  storybook: {
    knots: [
      {
        id: "dark",
        kind: "start",
        title: "天黑",
        brief: "灯还没亮。",
        diverts: [{ to: "lit", when: { path: "/n", op: "gte", value: 1 } }],
      },
      { id: "lit", kind: "end", title: "灯亮", brief: "灯亮了。" },
    ],
  },
}

runBrowserFixture(async ({ check, post }) => {
  /** Every write the page made, in order. */
  const writes: string[] = []
  const answers: Record<string, unknown>[] = []
  /** The library turns the card's saves down, and how many it has. */
  let refuseCard = false
  let refused = 0
  const script = (next: Script) => post("/__fixture/script", { method: "POST", body: JSON.stringify(next) })
  const input = (cmd: unknown) => post("/__input", { method: "POST", body: JSON.stringify(cmd) })
  const carry = carrying(post)
  /** Lets a file go over `el`, and says which box took it: the conversation's, the story's, or none. */
  const dropped = async (el: Element) => {
    const name = `drop-${performance.now()}.txt`
    const at = middleOf(el)
    await carry.over(at, { [name]: "潮" })
    const lit = all(".composer .box[data-dragging]").length
    await carry.drop(at, { [name]: "潮" })
    await quiet()
    const has = (list: readonly { name: string }[]) => list.some((a) => a.name === name)
    const took = [
      has(registry.get(chatBox).attachments) && "chat",
      has(registry.get(composition).attachments) && "story",
    ]
    editBox({ attachments: registry.get(chatBox).attachments.filter((a) => a.name !== name) })
    updateComposition({ attachments: registry.get(composition).attachments.filter((a) => a.name !== name) })
    await quiet()
    return `${took.filter(Boolean).join("+") || "none"}/${lit}`
  }
  const send = async (path: string, body: BodyInit, story?: StoryId) => {
    const res = await post("/api" + path, {
      method: "POST",
      body,
      ...(story !== undefined && { headers: { "x-tavern-story": String(story) } }),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`${path}: ${text}`)
    return text
  }
  /** A story whose first turn the upstream turned down with `refuse`. */
  const begun = async (refuse: number) => {
    const { current } = JSON.parse(await send("/stories", JSON.stringify({ card: FERRY }))) as { current: StoryId }
    await send("/", JSON.stringify({ kind: "greet" }), current)
    await script({ refuse })
    await send("/", JSON.stringify({ kind: "advance", input: { text: "上船。" } }), current)
    return current
  }
  await send("/cards", await (await post("/__fixture/ferry.zip")).arrayBuffer())
  await send("/cards", JSON.stringify(LAMP))
  const stumbled = await begun(400)
  const story = await begun(401)

  globalThis.fetch = tracked((to, init) => {
    const path = (typeof to === "string" ? to : to instanceof URL ? to.pathname : to.url).split("?")[0]
    if (init?.method && init.method !== "GET") writes.push(`${init.method} ${path}`)
    if (refuseCard && init?.method === "PUT" && path.endsWith("/cards/ferry/whole")) {
      refused++
      return Promise.resolve(Response.json({ message: "storage busy" }, { status: 503 }))
    }
    if (path.endsWith("/answers") && typeof init?.body === "string") answers.push(JSON.parse(init.body))
    return post(to, init)
  })
  await req("PUT /personas/:id", { params: { id: "guest" }, payload: { name: "船客", text: "渡河。" } })
  await Promise.all([boot(), preloadPages()]) // as main.tsx does
  render(() => <App />, document.getElementById("root")!)
  touch()
  await openStory(story)
  await quiet()

  const tab = () => activeOf(registry.get(tabs))
  const strip = () => registry.get(tabs).list
  const asked = () => writes.filter((w) => /\/chats(\/\d+\/commands)?$/.test(w)).length
  const rested = () => until(() => registry.get(held)?.log.head != null && !registry.get(running))

  // ── a story refused by its connection: the evidence, and nothing sent to the connection that just refused it
  const failed = registry.get(log).head!
  const storyTab = tab().id
  const analyzeKey = () => keyed(t("chat.incident"), `#node-${registry.get(log).head!}`)
  check(one(`#node-${failed}`)?.innerText.includes("401"), "the failed turn says what the upstream said")
  // several boxes are mounted at once; a file let go on the page is for the one in front
  let took = await dropped(one(`#node-${failed}`)!)
  check(took === "story/1", `over the story it is the story's: ${took}`)
  analyzeKey()!.click()
  check(await until(() => one(".chat-incident")), "the failed turn opens as a conversation")
  await quiet()
  took = await dropped(one(".chat-incident")!)
  check(took === "chat/1", `over the conversation on top of it, the conversation's: ${took}`)
  openImportCard()
  await until(() => one(".import-dropzone"))
  await quiet()
  took = await dropped(document.documentElement)
  check(took === "none/0", `with a dialog over the page, nobody's but the dialog's own: ${took}`)
  const zone = one(".import-dropzone")!
  await carry.over(middleOf(zone), { "old.png": pngOf() })
  check(
    zone.hasAttribute("data-dragging") && !one(".composer .box[data-dragging]"),
    "over its dropzone the file is the dropzone's, and no box answers",
  )
  took = await dropped(zone)
  check(took === "none/0", `and let go there it is in no box: ${took}`)
  await input({ kind: "key", key: "Escape" })
  await until(() => !one(".import-dropzone"))
  await quiet()
  const incident = tab().chat
  check(strip().length === 2 && tab().id !== storyTab, "it has a tab of its own")
  check(
    one(".chat-evidence")?.checkVisibility() && one(".chat-evidence")!.innerText.includes("401") && asked() === 0,
    `a 401 stands as evidence and sends nothing: ${writes.join(", ")}`,
  )
  check(
    one(".chat-incident .primary")?.textContent === t("app.goProviders"),
    "the evidence leads to the provider that refused",
  )

  // ── back to the turn it is about, in the tab still open; asked again, the same conversation in the same tab
  keyed(t("chat.backStory"))!.click()
  check(await until(() => tab().id === storyTab && tab().page === "reader"), "back finds the story's own tab")
  await quiet()
  analyzeKey()!.click()
  check(await until(() => tab().chat === incident), "asked again, the conversation already open is shown")
  await quiet()
  check(strip().length === 2 && asked() === 0, "no second tab, and still nothing sent")
  one(".chat-incident .primary")!.click()
  check(await until(() => registry.get(section) === "providers" && tab().page === "settings"), "one key to the setting")
  await quiet()
  took = await dropped(document.documentElement)
  check(took === "none/0", `the settings have no box, and the ones under them take nothing: ${took}`)
  history.back()
  check(await until(() => tab().page === "chat"), "and back")
  const chatTab = tab().id
  await remove(storyTab)
  await quiet()
  keyed(t("chat.backStory"))!.click()
  check(
    await until(() => tab().story === story && tab().page === "reader"),
    `a story whose tab was closed opens in one: ${JSON.stringify(tab())}`,
  )
  await quiet()
  check(
    strip().some((x) => x.id === chatTab && x.chat === incident) && box(`#node-${failed}`).top < innerHeight,
    "beside the conversation, on the turn it is about",
  )

  // ── a turn an upstream merely stumbled on: the analysis starts itself, once, and asks the player
  await script({
    replies: [
      { ...tool("diagnostics_incident", {}), reasoning: "先看故障记录。" },
      tool("ask_user", QUESTIONS),
      { text: "查完了。\n\n".repeat(40) },
    ],
  })
  await openStory(stumbled)
  await quiet()
  analyzeKey()!.click()
  check(
    await until(() => one(".chat-choice")),
    `the analysis starts itself and comes to its question: ${writes.join(", ")}`,
  )
  await quiet()
  check(asked() === 1, `one line sent, once: ${writes.join(", ")}`)
  const talk = registry.get(held)!.id
  const card = () => one(".chat-choice")!
  const picked = () => [...all('.chat-choice [aria-checked="true"]')].map((el) => el.closest(".option")!.textContent)
  const count = () => card().querySelector(".count")?.textContent
  const [ask, line] = [box(".chat-choice"), box(".chat-composer .box")]
  check(
    ask.bottom <= line.top && card().contains(document.activeElement),
    `the question stands over the composer, with the focus: ${ask.top}–${ask.bottom} over ${line.top}`,
  )
  check(!picked().length && count() === "1/2", "nothing is picked beforehand")
  press("Enter")
  await quiet()
  check(count() === "1/2", "Enter goes nowhere without an answer")
  press("2")
  press("1")
  await quiet()
  press("Enter")
  await quiet()
  press("1")
  press("3")
  await quiet()
  const own = one<HTMLTextAreaElement>(".chat-choice .own")!
  own.focus()
  type(own, "第 2 章的")
  press("2")
  await quiet()
  press("Enter")
  await quiet()
  check(
    !answers.length && all(".chat-choice .answer").length === 2 && document.activeElement === card(),
    `the last leads to the review, with the focus, and nothing is sent yet: ${JSON.stringify(answers)}`,
  )
  press("Enter")
  check(await rested(), "confirmed, the answer lets the run finish")
  await quiet()
  check(
    JSON.stringify(answers.at(-1)?.answers) ===
      JSON.stringify({ next: { selected: ["retry"] }, check: { selected: ["hat", "card"], freeText: "第 2 章的" } }),
    `every question is answered in one reply: ${JSON.stringify(answers.at(-1))}`,
  )
  check(
    !one(".chat-choice") && one(".chat-decided")?.textContent?.includes("重试一次"),
    `one quiet line says what was picked: ${one(".chat-decided")?.textContent}`,
  )

  // ── a page over the conversation gives its place back
  const view = () => one(".chat-main .scroll")!
  const chain = () => one(".chat-chain > .head")!
  view().dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }))
  if (chain().ariaExpanded !== "true") chain().click()
  await quiet()
  view().scrollTop = 90
  view().dispatchEvent(new Event("scroll"))
  await quiet()
  const stood = view().scrollTop
  const kept = (after: string) =>
    check(
      Math.abs(view().scrollTop - stood) <= 1 && stood > 0 && chain().ariaExpanded === "true",
      `${after} keeps the place and the opened steps: ${stood} to ${view().scrollTop}, ${chain().ariaExpanded}`,
    )
  keyed(t("chat.calls"), ".chat-turn")!.click()
  check(await until(() => all(".chat-calls .chat-call").length === 3), "each request is a line")
  await quiet()
  const step2 = all(".chat-calls .chat-call")[1]
  step2.click()
  await quiet()
  const detail = one(".chat-calls .pane.node")!
  const dscroll = detail.querySelector<HTMLElement>(".dscroll")!
  const widthBefore = dscroll.clientWidth
  const prefixBtn = detail.querySelector<HTMLButtonElement>(".chat-prefix-head")
  check(
    !!prefixBtn && prefixBtn.getAttribute("aria-expanded") === "false",
    "step 2 folds the carried prefix by default",
  )
  const deltaIndices = [...detail.querySelectorAll(".rv-msg header > span:first-child")].map((el) => el.textContent)
  check(
    deltaIndices.length > 0 && !deltaIndices.includes("#1"),
    `step 2 shows only added messages before expanding prefix: ${deltaIndices.join(", ")}`,
  )
  prefixBtn!.click()
  await quiet()
  const withPrefix = [...detail.querySelectorAll(".rv-msg header > span:first-child")].map((el) => el.textContent)
  check(
    prefixBtn!.getAttribute("aria-expanded") === "true" && withPrefix.includes("#1"),
    `expanding carried prefix reveals #1: ${withPrefix.join(", ")}`,
  )
  check(
    dscroll.clientWidth === widthBefore && getComputedStyle(dscroll).scrollbarGutter === "stable",
    `expanding prefix keeps scroll width stable (${widthBefore} -> ${dscroll.clientWidth}, gutter=${getComputedStyle(dscroll).scrollbarGutter})`,
  )
  detail.querySelector<HTMLButtonElement>('[role="tab"]:nth-of-type(2)')!.click()
  await quiet()
  check(
    detail.querySelector('[role="tab"]:nth-of-type(2)')?.getAttribute("aria-selected") === "true",
    "result tab opens the step response",
  )
  keyed(t("common.backToChat"), ".chat-calls")!.click()
  await until(() => tab().page === "chat")
  await quiet()
  kept("the requests page")
  openSettings("personas", "guest")
  await until(() => registry.get(page) === "settings")
  await quiet()
  history.back()
  await until(() => tab().page === "chat")
  await quiet()
  kept("the settings")

  // ── what it tried is drawn: a world's act and storyline, the operations of a script, a prompt as it is assembled
  await script({
    replies: [
      tool("world_act", { card: "lamp", state: { n: 0 }, action: { type: "light" }, node: 0 }),
      tool("world_story", { card: "lamp", state: { n: 1 } }),
      tool("code_run", { script: "return (await host.cards.list({})).cards.length" }),
      tool("prompt_preview", { card: "lamp" }),
      { text: "试过了。" },
    ],
  })
  const say = async (text: string) => {
    type(one<HTMLTextAreaElement>(".chat-composer textarea")!, text)
    await quiet()
    one(".chat-composer button[type=submit]")!.click()
  }
  editBox({ attachments: [{ name: "log.txt", mediaType: "text/plain", text: "灯油记账\n三两" }] })
  await quiet()
  await say("试试灯铺。")
  check(await until(() => all(".chat-turn").length === 2 && !registry.get(running)), "the tries end")
  await quiet()

  // the text sent with that line: kept by the library, read whole from the head, taken off the turn for good
  const texts = () => one<HTMLButtonElement>(".chat-head .attach-key")
  check(texts()?.textContent === "1", "the head counts the texts sent")
  texts()!.click()
  check(await until(() => one(".attach-open")), "and lists them")
  one(".attach-open")!.click()
  check(await until(() => one(".attach-pop .whole")?.textContent.includes("三两")), "each opens in place")
  keyed(t("common.back"), ".attach-pop")!.click()
  await quiet()
  one(".attach-row .icon")!.click()
  check(await until(() => one(".confirm")), "taking one off asks first")
  keyed(t("common.delete"), ".confirm")!.click()
  check(await until(() => !texts()), "the last one gone, so is its key")
  await quiet()
  const spoke = registry.get(held)!.log.nodes.get(registry.get(held)!.log.head!)!.input
  check(spoke.text === "试试灯铺。" && !spoke.attachments?.length, "the turn keeps its words")
  const tried = () => [...all(".chat-turn")].at(-1)!
  if (tried().querySelector(".chat-chain > .head")!.ariaExpanded !== "true")
    tried().querySelector<HTMLElement>(".chat-chain > .head")!.click()
  await quiet()
  for (const row of tried().querySelectorAll<HTMLElement>(".chat-tool > .head")) row.click()
  await until(() => tried().querySelector(".preview-meta"))
  await quiet()
  const drawn = (selector: string) => tried().querySelector<HTMLElement>(selector)?.innerText ?? ""
  check(
    drawn(".world").includes("light") && drawn(".world").includes("lit"),
    `an act reads as what was done and what came of it: ${drawn(".world")}`,
  )
  check(
    drawn(".world-story").includes("天黑") &&
      drawn(".world-story").includes("灯亮") &&
      drawn(".world-story").includes("1"),
    `a storyline reads by its knots, each condition beside its value: ${drawn(".world-story")}`,
  )
  check(drawn(".script-calls").includes(t("trace.cardsList")), `a script lists what it ran: ${drawn(".script-calls")}`)
  keyed(t("promptTree.preview"), ".preview-meta")!.click()
  check(await until(() => tab().page === "prompt-tree"), "a previewed prompt opens in the Prompt Tree")
  await quiet()
  history.back()
  await until(() => tab().page === "chat")
  await quiet()

  // ── beside the workshop: a card of its own next to the workshop's, the card there named in its box
  await editCard(FERRY)
  await quiet()
  const place = () => one("#chat-page")!
  const key = () => one<HTMLButtonElement>('[aria-controls="chat-page"]')!
  if (key().ariaExpanded === "true") {
    key().click()
    await quiet()
  }
  key().click()
  await quiet()
  const [desk, column] = [box(".workshop-page"), box("#chat-page")]
  check(
    place().dataset.place === "column" && !place().inert && desk.right < column.left,
    `the conversation is a separate floating card beside the workshop: ${desk.right} | ${column.left}–${column.right}`,
  )
  took = await dropped(one(".workshop-page")!)
  check(took === "chat/1", `a file let go over the workshop is for the talk beside it: ${took}`)
  key().click()
  await quiet()
  took = await dropped(one(".workshop-page")!)
  check(took === "none/0", `and for nobody once the talk is closed: ${took}`)
  key().click()
  await quiet()
  const about = () => [...all(".chat-composer .tray .chip.ref")].map((el) => el.textContent.trim()).join()
  check(
    one<HTMLTextAreaElement>(".chat-composer textarea")!.value === "" && about().endsWith("渡口"),
    `opened, the talk has the card in its box and no words: ${about()}`,
  )
  const doors = [...all(".workshop-page button")].filter((b) => (b.ariaLabel ?? b.textContent).includes("助手"))
  check(doors.length === 1 && doors[0] === key(), `one key in the workshop leads to it: ${doors.length}`)
  const seam = () => one(".companion-resizer")!
  seam().focus()
  press("ArrowLeft")
  await quiet()
  check(
    seam().ariaValueNow === "400" && Math.abs(box("#chat-page").width - 400) < 1,
    `the seam between them is stepped from the keyboard: ${box("#chat-page").width}`,
  )
  check(tab().page === "manuscript" && registry.get(held)?.id === talk, "the card keeps the stage, the talk goes on")

  // ── a dialog over the workshop holds the conversation where it stands; only a closed one is out of sight
  const pageWidth = () => document.documentElement.scrollWidth
  const seen = () => {
    const { visibility, opacity } = getComputedStyle(place())
    return place().checkVisibility() && visibility === "visible" && opacity === "1"
  }
  const standing = () =>
    `inert ${place().inert}, seen ${seen()}, left ${box("#chat-page").left}, page ${pageWidth()} in ${innerWidth}`
  const { left } = box("#chat-page")
  const inPlace = () => seen() && box("#chat-page").left === left && pageWidth() <= innerWidth
  const away = () => place().inert && place().hasAttribute("data-closed") && !seen() && pageWidth() <= innerWidth
  const dialog = () => one('[role="dialog"].modal')
  const opened = async (row: string) => {
    one(row)!.click()
    check(await until(dialog), `${row} opens its dialog`)
    await quiet()
  }
  const shut = async () => {
    await input({ kind: "key", key: "Escape" })
    check(await until(() => !dialog()), "Escape closes the dialog")
    await quiet()
  }
  const toTab = async (name: string) => {
    keyed(name, ".wtabs")!.click()
    await quiet()
  }
  const OPENING = ".workshop-opening-row .workshop-open"
  await opened(OPENING)
  check(
    place().inert && inPlace(),
    `under an opening the talk stays in sight, out of reach: ${standing()}, was ${left}`,
  )
  const words = one<HTMLTextAreaElement>("#workshop-opening-text")!
  const writing = one(".workshop-writing")!
  type(words, `${words.value}\n\n`.repeat(4))
  await quiet()
  check(
    writing.scrollHeight > writing.clientHeight && writing.scrollTop === 0,
    `the opening is longer than its dialog: ${writing.scrollHeight} in ${writing.clientHeight}`,
  )
  // the middle of what shows of the words
  const [text, room] = [words.getBoundingClientRect(), writing.getBoundingClientRect()]
  const at = { x: text.left + text.width / 2, y: (text.top + Math.min(text.bottom, room.bottom)) / 2 }
  check(document.elementFromPoint(at.x, at.y) === words, "the pointer is over the words")
  await input({ kind: "wheel", ...at, deltaY: 120 })
  check(await until(() => writing.scrollTop > 0), "the wheel turned over the words scrolls the dialog")
  await shut()
  check(!place().inert && inPlace(), `the dialog closed, the talk is in reach again: ${standing()}`)
  await toTab(t("prompts.tab"))
  await opened(".prompt-row")
  check(place().inert && inPlace(), `the same under a prompt: ${standing()}, was ${left}`)
  await shut()
  check(!place().inert && inPlace(), `and after it: ${standing()}`)
  await toTab(t("workshop.tabCard"))
  key().click()
  await quiet()
  check(away(), `closed, the talk is out of sight: ${standing()}`)
  await opened(OPENING)
  check(away(), `a dialog does not bring it back: ${standing()}`)
  await shut()
  check(away(), `nor does closing one: ${standing()}`)
  // held at the first frame of its way in, where it stands past the window's edge
  key().click()
  flush()
  const entry = place().getAnimations()
  for (const a of entry) {
    a.pause()
    a.currentTime = 0
  }
  check(
    box("#chat-page").right > innerWidth && pageWidth() <= innerWidth,
    `on its way in it widens no page: ${box("#chat-page").right}, ${standing()}`,
  )
  for (const a of entry) a.finish()
  await quiet()
  check(!place().inert && inPlace(), `and it stands where it did: ${standing()}`)

  // ── a line sent beside the card goes after the card's own unsaved words; a draft opens on the stage
  await script({
    replies: [tool("cards_draft", { card: LANTERN, summary: "守灯人的新卡" }), { text: "草稿好了。" }],
  })
  type(one<HTMLTextAreaElement>(".workshop-title")!, "夜渡")
  const from = writes.length
  await say("照这张卡写一个守灯人。")
  check(await until(() => one(".chat-draft")), "the assistant leaves a draft")
  check(await rested(), "and ends its turn")
  await quiet()
  const after = writes.slice(from)
  const [saved, sent] = ["/cards/ferry", "/commands"].map((part) => after.findIndex((w) => w.includes(part)))
  check(saved >= 0 && saved < sent, `the card is saved before the line goes: ${after.join(", ")}`)
  keyed(t("chat.openDraft"), ".chat-draft")!.click()
  check(
    await until(() => one<HTMLTextAreaElement>(".workshop-title")?.value === "守灯人"),
    "the draft opens as a card on the stage",
  )
  await quiet()
  check(
    registry.get(cards).some((c) => c.title === "守灯人") && !place().inert && registry.get(held)?.id === talk,
    "the conversation stays beside it",
  )
  check(about().endsWith("守灯人") && !about().includes("渡"), `and goes on about the card now open: ${about()}`)

  // ── a write is asked for, and its receipt leads to what changed
  const persona = { id: "guest", name: "船客", text: "渡河。" }
  await script({
    replies: [
      tool("config_apply", {
        target: { kind: "persona", id: "guest" },
        revision: snapshotHash(persona),
        changes: [{ path: "/name", from: persona.name, to: "摆渡客" }],
        summary: "改名",
      }),
      { text: "改好了。" },
    ],
  })
  await say("把船客改名。")
  check(await rested(), "a write goes straight through and the turn ends")
  await quiet()
  one(".chat-receipt .target")!.click()
  check(
    await until(() => tab().page === "settings" && registry.get(section) === "personas"),
    "a receipt's title leads to what it changed",
  )
  await quiet()
  history.back()
  await until(() => tab().page === "manuscript")
  await quiet()

  // ── narrow: a drawer over the card, closed until asked for
  await input({ kind: "size", width: 390, height: 800 })
  await until(
    () => one<HTMLButtonElement>('[aria-controls="chat-page"]')?.ariaExpanded === "false" && !one("#chat-page"),
  )
  await quiet()
  check(!one("#chat-page"), "under 72rem it waits off the card")
  took = await dropped(one(".workshop-page")!)
  check(took === "none/0", `a drawer waiting off the card takes no file: ${took}`)
  key().focus()
  key().click()
  await until(() => Boolean(one('.companion-drawer[role="dialog"]')) && Boolean(one("#chat-page")))
  await quiet()
  const narrowDlg = one<HTMLElement>('.companion-drawer[role="dialog"]')!
  check(!place().inert && narrowDlg.contains(document.activeElement), "its key draws it, with the focus")
  const across = () => {
    const { left, right } = place().getBoundingClientRect()
    return left === 0 && right === innerWidth
  }
  check(await until(across), `on a phone it is the whole screen: from ${place().getBoundingClientRect().left}`)
  await input({ kind: "key", key: "Escape" })
  await until(() => !one('.companion-drawer[role="dialog"]'))
  await quiet()
  check(!one("#chat-page") && tab().page === "manuscript", "Escape closes the drawer and nothing under it")
  check(document.activeElement === key(), "and the focus is back on its key")
  await select(chatTab)
  check(
    await until(() => tab().chat === incident && one<HTMLElement>("#chat-page")?.dataset.place === "stage"),
    "its own tab is as it was",
  )

  // ── a conversation's own failed turn goes the same way: its evidence bound, no word put in anyone's composer
  await input({ kind: "size", width: 1280, height: 800 })
  await quiet()
  const lineBox = () => one<HTMLTextAreaElement>(".chat-composer textarea")!
  const failure = () => keyed(t("chat.incident"), ".chat-turn .chat-failure")
  await script({ refuse: 400 })
  await newChat()
  await quiet()
  await say("今晚有雾吗？")
  check(await until(failure), "a refused turn of a conversation can be looked into")
  await quiet()
  const { id: asking, log: spoken } = registry.get(held)!
  const askingTab = tab().id
  await script({ replies: [tool("diagnostics_incident", {}), { text: "请求太长了。" }] })
  failure()!.click()
  check(
    await until(() => registry.get(held)?.grant?.conversationId === asking && one(".chat-incident")),
    "it opens as a conversation bound to that turn",
  )
  check(lineBox().value === "" && tab().id !== askingTab, `in a tab of its own, its composer empty: ${lineBox().value}`)
  check(await rested(), "and the analysis starts itself, as a story's does")
  await quiet()
  const { id: bound, grant } = registry.get(held)!
  check(grant?.source === "chat" && grant.nodeId === spoken.head, `it is about the turn that failed: ${grant?.nodeId}`)
  const title = one(".chat-incident .head")!.innerText
  check(
    title.includes("今晚有雾吗？") && !keyed(t("chat.backStory")),
    `by the conversation's name, no story's: ${title}`,
  )
  keyed(t("common.backToChat"), ".chat-incident")!.click()
  check(await until(() => tab().id === askingTab && registry.get(held)?.id === asking), "back finds its own tab")
  await quiet()
  check(lineBox().value === "" && !one(".chat-incident"), "as it was left")
  failure()!.click()
  check(await until(() => registry.get(held)?.id === bound), "asked again, the analysis already open is shown")
  await quiet()

  // ── beside the workshop another conversation is picked, or a new one begun, and the card stays where it is
  await editCard(FERRY)
  await quiet()
  if (key().ariaExpanded !== "true") {
    key().click()
    await quiet()
  }
  const here = tab().id
  const tabCount = strip().length
  const chats = () => one(".companion-chats")
  const rowOf = (name: string) =>
    [...all(".companion-chats .story-row")].find((el) => el.querySelector(".name")!.textContent.trim() === name)
  const list = async () => {
    keyed(t("workshop.companionChats"), "#chat-page")!.click()
    check(await until(chats), "the panel's key lists the conversations")
    await quiet()
  }
  const stays = () => tab().page === "manuscript" && !place().inert && inPlace() && strip().length === tabCount
  await list()
  const [pop, panel] = [box(".companion-chats"), box("#chat-page")]
  check(
    pop.left >= panel.left && pop.right <= panel.right,
    `the list stays over the panel, off the card: ${pop.left}–${pop.right} in ${panel.left}–${panel.right}`,
  )
  const listed = all(".companion-chats .story-row").length
  check(
    one('.companion-chats .story-row[aria-current="true"]') && listed > 1,
    `the one beside the card is marked among them: ${listed}`,
  )
  type(one<HTMLInputElement>(".companion-chats input")!, "今晚有雾")
  check(await until(() => all(".companion-chats .story-row").length < listed), "a search narrows them")
  await quiet()
  rowOf("今晚有雾吗？")!.click()
  check(await until(() => registry.get(held)?.id === asking), "the one picked is read in place")
  await quiet()
  check(!chats() && stays(), `the list closes, the panel and the card stay: ${standing()}`)
  check(registry.get(held)!.settings.mode !== "agent", "though it is no Agent's")
  key().click()
  await quiet()
  check(place().inert, "it closes by its key as any does")
  key().click()
  await quiet()
  check(stays() && registry.get(held)?.id === asking, "and opens again on the same conversation")

  const begin = async () => {
    await list()
    keyed(t("chat.new"), ".companion-chats")!.click()
    await until(() => tab().beside === "draft" && !chats())
    await quiet()
  }
  await begin()
  check(stays() && place().dataset.mode === "agent", `a new one is Agent's, in the same panel: ${standing()}`)
  check(lineBox().value === "" && about().endsWith("夜渡"), `with the card in its box: ${about()}`)
  check(await until(() => document.activeElement === lineBox()), "and the focus in it")
  type(lineBox(), "写到一半的话")
  editBox({ attachments: [{ name: "half.txt", mediaType: "text/plain", text: "半页" }] })
  setDraftSettings(draftKeyOf(tab()), { model: RELAYED })
  await quiet()
  await list()
  rowOf("今晚有雾吗？")!.click()
  await until(() => registry.get(held)?.id === asking)
  await quiet()
  check(
    await until(() => localStorage.getItem("tabs")?.includes("写到一半的话")),
    "the device keeps what was begun while another conversation stands there",
  )
  await begin()
  check(lineBox().value === "写到一半的话", `what was begun waits where it was left: ${lineBox().value}`)

  // ── the panel's conversation on the whole stage: the card saved first, a draft with all it holds
  const expand = () => keyed(t("workshop.expandCompanion"), "#chat-page")!
  type(one<HTMLTextAreaElement>(".workshop-title")!, "夜渡二")
  const before = writes.length
  expand().click()
  check(await until(() => tab().page === "chat"), "the draft takes the whole stage")
  await quiet()
  check(
    writes.slice(before).some((w) => w.includes("/cards/ferry")),
    `the card is saved on the way: ${writes.slice(before).join(", ")}`,
  )
  const settings = registry.get(draftSettings)[draftKeyOf(tab())]
  const carried = registry.get(chatBox)
  check(
    tab().id === here && tab().chat === "draft" && tab().beside === undefined && strip().length === tabCount,
    `in the same tab: ${JSON.stringify(tab())}`,
  )
  check(
    lineBox().value === "写到一半的话" &&
      carried.attachments.map((a) => a.name).join() === "half.txt" &&
      about().endsWith("夜渡") &&
      settings?.mode === "agent" &&
      settings.model?.model === RELAYED.model,
    `its words, file, card and settings came along: ${JSON.stringify([carried, settings])}`,
  )
  check(
    !keyed(t("workshop.expandCompanion")) && !keyed(t("workshop.companionChats")),
    "on the whole stage it has neither key",
  )
  await editCard(FERRY)
  await quiet()
  check(!place().inert && lineBox().value === "写到一半的话", "back in the workshop it goes along again")
  await list()
  rowOf("今晚有雾吗？")!.click()
  await until(() => registry.get(held)?.id === asking)
  await quiet()
  // a card that could not be saved is not left
  refuseCard = true
  type(one<HTMLTextAreaElement>(".workshop-title")!, "夜渡三")
  expand().click()
  await until(() => refused > 0)
  await quiet()
  check(stays(), `with the card unsaved the workshop stays: ${JSON.stringify(tab())}`)
  refuseCard = false
  expand().click()
  check(
    await until(() => tab().page === "chat" && tab().chat === asking && registry.get(held)?.id === asking),
    `saved, the conversation takes the whole stage: ${JSON.stringify(tab())}`,
  )
  await quiet()
  check(place().dataset.place === "stage" && seen() && strip().length === tabCount, "in the same tab, in sight")

  // ── on a narrow screen the companion opens in the shared modal Drawer; the list opens over it and stays when one is picked
  await editCard(FERRY)
  await input({ kind: "size", width: 800, height: 800 })
  check(
    await until(
      () => one<HTMLButtonElement>('[aria-controls="chat-page"]')?.ariaExpanded === "false" && !one("#chat-page"),
    ),
    "narrow, the companion drawer starts closed",
  )
  check(!one(".dock-scrim"), "no legacy .dock-scrim element")
  key().click()
  const companionDlg = () => one<HTMLElement>('.companion-drawer[role="dialog"]')
  check(
    await until(() => Boolean(companionDlg()) && one<HTMLElement>("#chat-page")?.dataset.place === "drawer"),
    "key opens the companion modal drawer",
  )
  await quiet()
  check(
    companionDlg()!.getAttribute("aria-modal") === "true" &&
      companionDlg()!.getAttribute("aria-label") === t("chat.mode.agent") &&
      companionDlg()!.contains(document.activeElement),
    "companion drawer exposes modal semantics, localized label, and holds focus",
  )
  // Tab and Shift+Tab cycle strictly inside the companion drawer
  for (let i = 0; i < 6; i++) {
    await input({ kind: "key", key: "Tab" })
    check(companionDlg()!.contains(document.activeElement), `companion Tab #${i + 1} stays inside drawer`)
  }
  await input({ kind: "key", key: "Tab", shift: true })
  check(companionDlg()!.contains(document.activeElement), "companion Shift+Tab stays inside drawer")
  // Escape closes the drawer and restores focus to the companion key
  await input({ kind: "key", key: "Escape" })
  check(await until(() => !companionDlg()), "Escape closes the companion drawer")
  check(await until(() => document.activeElement === key()), "Escape restores focus to companion key")
  // Backdrop click closes the drawer and restores focus to the companion key
  key().click()
  check(await until(() => Boolean(companionDlg())), "reopens companion drawer")
  await quiet()
  await input({ kind: "click", x: 16, y: 400 })
  check(await until(() => !companionDlg()), "backdrop click closes the companion drawer")
  check(await until(() => document.activeElement === key()), "backdrop click restores focus to companion key")

  // Reopen at phone width (390px) and verify popover nesting + expand to stage
  await input({ kind: "size", width: 390, height: 800 })
  await quiet()
  key().click()
  check(
    await until(() => Boolean(companionDlg()) && one<HTMLElement>("#chat-page")?.dataset.place === "drawer"),
    "opens at phone width",
  )
  await quiet()
  await list()
  await input({ kind: "key", key: "Escape" })
  check(await until(() => !chats()), "Escape closes the list")
  await quiet()
  check(!place().inert, "and not the drawer under it")
  await begin()
  check(!place().inert && place().dataset.mode === "agent", "a new one is begun in the drawer")
  await list()
  rowOf("今晚有雾吗？")!.click()
  check(await until(() => registry.get(held)?.id === asking && !chats()), "one is picked in it")
  await quiet()
  check(!place().inert && tab().page === "manuscript", "and the drawer stays open on it")
  expand().click()
  check(
    await until(() => tab().page === "chat" && one<HTMLElement>("#chat-page")?.dataset.place === "stage"),
    "it leads to the whole stage too",
  )
  await quiet()
  check(seen() && !place().inert, `in sight: ${standing()}`)
})
