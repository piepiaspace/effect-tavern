// A SillyTavern card ported with Agent, by hand, in the whole App over a real library and a scripted model
// (companion-host.ts): the player's notes and the card's picture are dropped on the line, the port is drafted, and a
// batch of questions is answered in every way one can be: picked, picked and written beside, only written, skipped. The
// review sums them up, leads back to any of them and alone sends; what the model is sent next is held to what it said.
import { render } from "@solidjs/web"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { App } from "../src/App.tsx"
import { registry } from "../src/atom.ts"
import { newChat } from "../src/chat-pages.ts"
import { held, running } from "../src/chat-state.ts"
import { t } from "../src/i18n.ts"
import { preloadPages } from "../src/page-chunks.ts"
import { boot } from "../src/pages.ts"
import type { Script } from "./companion-host.ts"
import { carrying, middleOf, type Carried } from "./drag.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { cardText, pngOf, tEXt } from "./png.ts"
import { quiet, touch, tracked, until } from "./settle.ts"
import "../src/app.css"

const NOTES = "移植要求：保留渡口的雨。\n不要数值面板。\n"
const TAVERN = {
  spec: "chara_card_v3",
  spec_version: "3.0",
  data: {
    name: "阿渡",
    description: "{{char}}在渡口撑船。",
    first_mes: "「上船吧。」",
    // past what a line carries whole, so the model reads it by its hash
    character_book: { entries: [{ id: 0, keys: ["河"], comment: "河志", content: "河水记得渡客。".repeat(1200) }] },
  },
}
const PORT = {
  id: "ferryman",
  title: "雨夜渡口",
  fiction: [{ id: "adu", text: "阿渡在渡口撑船。" }],
  greetings: [{ text: "「上船吧。」" }],
  lore: [],
  guard: [],
}
const option = (id: string, label: string) => ({ id, label })
const QUESTIONS = {
  items: [
    { id: "pov", question: "用第几人称？", options: [option("second", "第二人称"), option("third", "第三人称")] },
    {
      id: "keep",
      question: "保留哪些设定？",
      multiSelect: true,
      options: [option("lamp", "船灯"), option("river", "河志"), option("rain", "雨夜")],
    },
    { id: "voice", question: "阿渡怎么说话？", options: [option("plain", "平实")] },
    { id: "ending", question: "要写结局吗？", options: [option("yes", "要写")] },
  ],
}
const one = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<E>(selector)
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const tool = (name: string, input: unknown) => ({ text: "", toolCalls: [{ name, input, id: name }] })
type Message = { role: string; content: string; tool_call_id?: string }

runBrowserFixture(async ({ check, post }) => {
  const script = (replies: Script["replies"]) =>
    post("/__fixture/script", { method: "POST", body: JSON.stringify({ replies }) })
  const heard = async () => (await (await post("/__fixture/heard")).json()) as Message[]
  const result = async (id: string) =>
    JSON.parse((await heard()).findLast((m) => m.tool_call_id === id)?.content ?? "null") as unknown
  const carry = carrying(post)
  /** The answers the page sent, and whether the next is lost on its way. */
  const sent: { answers: unknown }[] = []
  let lost = false
  globalThis.fetch = tracked(async (to, init) => {
    const path = typeof to === "string" ? to : to instanceof URL ? to.pathname : to.url
    if (path.endsWith("/answers") && typeof init?.body === "string") {
      sent.push(JSON.parse(init.body))
      if (lost) return new Response("{}", { status: 503 })
    }
    return post(to, init)
  })
  await Promise.all([boot(), preloadPages()]) // as main.tsx does
  render(() => <App />, document.getElementById("root")!)
  touch()
  await quiet()
  await newChat()
  await until(() => one(".chat-composer textarea"))
  await quiet()

  const write = async (el: HTMLElement, text: string) => {
    el.focus()
    document.execCommand("insertText", false, text)
    await quiet()
  }
  /** A line with a file let go on it, sent, and the turn it starts. */
  const say = async (text: string, files: Carried = {}) => {
    if (Object.keys(files).length) {
      await carry.drop(middleOf(one(".chat-composer .box")!), files)
      check(await until(() => all(".chat-composer .tray .text-card").length === 1), "the file is on the line")
    }
    await write(one(".chat-composer textarea")!, text)
    one(`.chat-composer [aria-label="${t("composer.send")}"]`)!.click()
  }
  const rested = () => until(() => registry.get(held)?.log.head != null && !registry.get(running))

  const agent = all('.chat-composer .tools [role="radio"]').find((el) => el.textContent.includes(t("chat.mode.agent")))
  agent!.click()
  await quiet()

  // ── the notes, then the card inside its picture
  await script([{ text: "记下了。" }])
  await say("先看我的移植要求", { "要求.txt": NOTES })
  check(await until(() => all(".spoke").length === 1), "the first line opens the chat")
  check(await rested(), "and is answered")
  const said = (messages: readonly Message[]) => JSON.stringify(messages)
  const inJson = (text: string) => JSON.stringify(text).slice(1, -1)
  check(said(await heard()).includes(inJson(NOTES)), "the model has the notes whole")

  const card = JSON.stringify(TAVERN)
  const hash = hashUtf8(card)
  await script([tool("cards_unroll", { hash }), { text: "一个人物，一条世界书。" }])
  await say("再看这张酒馆卡，怎么拆？", { "阿渡.png": pngOf(tEXt("ccv3", cardText(TAVERN))) })
  check(await until(() => all(".spoke").length === 2), "the card goes in the same chat")
  check(await rested(), "and is taken apart")
  const outline = (await result("cards_unroll")) as { ok: boolean; value: { name: string; triggers: unknown[] } }
  check(
    outline?.ok && outline.value.name === "阿渡" && outline.value.triggers.length === 1,
    `by the hash the picture's card was kept under: ${JSON.stringify(outline).slice(0, 200)}`,
  )
  check(said(await heard()).includes(inJson(NOTES)), "the notes are still in the conversation")

  // ── the port, and what it asks
  await script([
    tool("cards_draft", { card: PORT, summary: "照原卡搬过来" }),
    tool("ask_user", QUESTIONS),
    { text: "照你说的改。" },
  ])
  await say("就这么移植，拿不准的问我")
  check(await until(() => one(".chat-choice")), "the questions come up")
  await quiet()
  const count = () => one(".chat-choice .count")?.textContent
  const key = async (name: "prev" | "skip" | "next" | "review" | "sendAll") => {
    const label = t(`chat.choice.${name}`)
    all(".chat-choice button")
      .find((b) => b.textContent.trim() === label || b.ariaLabel === label)!
      .click()
    await quiet()
  }
  const pick = async (label: string) => {
    all(".chat-choice .option")
      .find((el) => el.textContent.includes(label))!
      .click()
    await quiet()
  }
  const own = () => one<HTMLTextAreaElement>(".chat-choice .own")!
  const press = async (name: string) => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))
    await quiet()
  }
  const rows = () => all(".chat-choice .answer")
  /** What the review says for each question. */
  const review = () => rows().map((row) => row.querySelector(".given")!.textContent)
  const reads = (want: readonly string[], why: string) =>
    check(JSON.stringify(review()) === JSON.stringify(want), `${why}: ${JSON.stringify(review())}`)
  const marked = () => all('.chat-choice [aria-checked="true"]').map((el) => el.closest(".option")!.textContent)
  const onCard = () => document.activeElement === one(".chat-choice")
  const SKIPPED = t("chat.choice.skipped")
  await pick("第三人称")
  await key("next")
  await pick("雨夜")
  await pick("船灯")
  await write(own(), "渡钱是一句真话")
  await key("next")
  check(count() === "3/4" && own().value === "", `each question has a line of its own: ${count()} ${own().value}`)
  // skipped, gone back to and answered after all: the answer stands
  await key("skip")
  check(count() === "4/4" && one(".chat-choice"), `a skip passes one question, not the batch: ${count()}`)
  await key("prev")
  await write(own(), "每句不超过十个字")
  await key("next")
  await key("skip")

  // ── the review: what goes out for each, and nothing gone yet
  reads(
    ["第三人称", `雨夜、船灯${t("chat.sum.sep")}渡钱是一句真话`, "每句不超过十个字", SKIPPED],
    "the last one leads to the review",
  )
  check(
    rows().every((row, i) => row.querySelector(".asked")!.textContent === QUESTIONS.items[i].question),
    "each under its own question",
  )
  check(
    rows()
      .map((row) => row.querySelector(".n")!.textContent)
      .join() === "1,2,3,4",
    "and its number",
  )
  const tally = [t("chat.choice.answered", { n: 3 }), t("chat.choice.skippedCount", { n: 1 })].join(t("chat.sum.sep"))
  check(count() === tally && onCard(), `counted, with the focus on the card: ${count()}`)
  await press("1")
  check(!sent.length && rows().length === 4, "a number picks nothing here, and nothing is sent")
  // back to one, as it was left; changed, it leads straight to the review
  rows()[1].focus()
  await press("Enter")
  check(rows().length === 4 && !sent.length, "Enter on a row is the row's, not the review's")
  rows()[1].click()
  await quiet()
  check(
    count() === "2/4" && marked().length === 2 && own().value === "渡钱是一句真话" && onCard(),
    `a row leads to its question as it was left: ${count()} ${marked().join()} ${own().value}`,
  )
  await pick("雨夜")
  await pick("河志")
  await key("review")
  reads(
    ["第三人称", `船灯、河志${t("chat.sum.sep")}渡钱是一句真话`, "每句不超过十个字", SKIPPED],
    "a change leads back, and is there",
  )
  // a skipped one looked at again stays skipped, from the keyboard too; an answer taken back is a skip, and says so
  rows()[3].click()
  await quiet()
  await press("Enter")
  check(review()[3] === SKIPPED, `looked at and left, it is still skipped: ${review()[3]}`)
  rows()[0].click()
  await quiet()
  await press("2")
  await key("review")
  check(review()[0] === SKIPPED, `an answer taken back reads as skipped: ${review()[0]}`)
  rows()[0].click()
  await quiet()
  await press("2")
  await press("Enter")
  // however long, an answer is a line of its tile here, and whole on its own page
  const heights = () => [...new Set(rows().map((row) => row.offsetHeight))]
  const [height] = heights()
  rows()[2].click()
  await quiet()
  const long = "雨声大的时候不开口。".repeat(20)
  const short = own().offsetHeight
  own().select()
  await write(own(), long)
  check(own().offsetHeight > short, `the line grows with what is written: ${short} to ${own().offsetHeight}`)
  await key("review")
  check(review()[2] === long && heights().join() === String(height), `every tile keeps one height: ${heights().join()}`)
  const pane = one(".chat-choice .ask")!
  check(pane.scrollHeight <= pane.clientHeight, `and four stand whole: ${pane.scrollHeight} in ${pane.clientHeight}`)
  rows()[2].click()
  await quiet()
  own().select()
  await write(own(), "每句不超过十个字")
  await key("review")
  // lost on its way, the review stands and can be sent again
  lost = true
  await key("sendAll")
  check(
    await until(() => all(".chat-choice button").every((b) => !(b as HTMLButtonElement).disabled)),
    "it can go again",
  )
  lost = false
  await quiet()
  reads(
    ["第三人称", `船灯、河志${t("chat.sum.sep")}渡钱是一句真话`, "每句不超过十个字", SKIPPED],
    "a reply that is lost loses no answer",
  )
  check(sent.length === 1 && onCard(), `it went once, and the card has the focus again: ${sent.length}`)
  await press("Enter")
  check(await until(() => !one(".chat-choice")), "Enter confirms")
  check(await rested(), "and the run goes on")
  check(
    sent.length === 2 && JSON.stringify(sent[0]) === JSON.stringify(sent[1]),
    `all of it in one reply, the same the second time: ${JSON.stringify(sent)}`,
  )
  await quiet()
  const told = JSON.stringify(await result("ask_user"))
  const answers = {
    pov: { selected: ["third"] },
    keep: { selected: ["lamp", "river"], freeText: "渡钱是一句真话" },
    voice: { selected: [], freeText: "每句不超过十个字" },
  }
  check(
    told === JSON.stringify({ ok: true, value: { kind: "choice", answers, skipped: ["ending"] } }),
    `the model hears each answer and which was skipped: ${told}`,
  )
  const line = one(".chat-decided")?.textContent ?? ""
  check(
    ["第三人称", "船灯", "河志", "渡钱是一句真话", "每句不超过十个字", t("chat.choice.skipped")].every((w) =>
      line.includes(w),
    ),
    `and the page says the same: ${line}`,
  )
  check(one(".chat-draft")?.textContent.includes("雨夜渡口"), "the draft is there to open")

  // ── every question skipped is an answer too
  await script([tool("ask_user", QUESTIONS), { text: "那我自己定。" }])
  await say("再问一遍")
  check(await until(() => one(".chat-choice")), "asked again")
  await quiet()
  const wait = () => all(".chat-main .state").at(-1)?.textContent
  // the card can come a moment before the call's own row says so
  check(
    await until(() => wait() === t("chain.choosing")),
    `the call says it waits for a choice, not for leave: ${wait()}`,
  )
  for (const _ of QUESTIONS.items) await key("skip")
  reads([SKIPPED, SKIPPED, SKIPPED, SKIPPED], "the review says that all are skipped")
  check(count() === t("chat.choice.allSkipped") && sent.length === 2, `and waits for a word: ${count()}`)
  await key("sendAll")
  check(await rested(), "the run goes on")
  await quiet()
  const none = JSON.stringify(await result("ask_user"))
  check(
    none ===
      JSON.stringify({ ok: true, value: { kind: "choice", answers: {}, skipped: ["pov", "keep", "voice", "ending"] } }),
    `the model hears that all were skipped: ${none}`,
  )
  check(all(".chat-decided").at(-1)?.textContent?.includes(t("chat.choice.dismissed")), "and one line says so")
})
