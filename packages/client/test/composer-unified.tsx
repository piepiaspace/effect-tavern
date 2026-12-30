// The one composer (#369) over a real library and a model that answers when told to (test/ui.ts): on Home, in a free chat
// and in a story. A long paste and a file become cards that go with the line and come back with it, `@` and `/` work on
// an Agent's line, and a line written while a turn is in flight waits for it.
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { CardId, ModelId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { render } from "@solidjs/web"
import { Show } from "solid-js"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { card } from "../src/card-view.ts"
import { ChatPage } from "../src/chat-reader.tsx"
import { waiting } from "../src/chat-box.ts"
import { held, line as turns, running } from "../src/chat-state.ts"
import { Composer } from "../src/composer.tsx"
import { composition, emptyDraft, queued, updateComposition } from "../src/composition.ts"
import { AppToasts } from "../src/toast.tsx"
import { Home } from "../src/home.tsx"
import { EFFORTS } from "../src/effort.ts"
import { t } from "../src/i18n.ts"
import { AUTHOR, NARRATOR } from "../src/agents.ts"
import { agents, cards, providers, stories } from "../src/library.ts"
import { Shell } from "../src/shell.tsx"
import { page } from "../src/tab-state.ts"
import { log, stage } from "../src/turn-state.ts"
import { carrying, middleOf } from "./drag.ts"
import { makeCardView, makeStoryRow, rolesOn, running as runs, timelineNode } from "./fixtures.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { cardText, pngOf, tEXt } from "./png.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

runBrowserFixture(async ({ check, post }) => {
  globalThis.fetch = tracked((input, init) => post(input, init))
  const $ = <E extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<E>(sel)
  const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)]
  const line = () => $<HTMLTextAreaElement>(".composer textarea:not(.note)")!
  const named = (label: string) => $(`.composer [aria-label="${label}"]`)
  const names = (sel: string) => $$(sel).map((el) => el.textContent.trim())
  const type = async (value: string) => {
    line().focus()
    line().select()
    // the browser's own edit: the reference menu opens on what a person types, never on a value set by script
    if (value) document.execCommand("insertText", false, value)
    else document.execCommand("delete")
    await quiet()
  }
  const key = async (init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    document.activeElement!.dispatchEvent(e)
    await quiet()
    return e.defaultPrevented
  }
  const send = () => key({ key: "Enter", ctrlKey: true })
  const paste = async (text: string) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData("text/plain", text)
    const e = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData })
    line().dispatchEvent(e)
    await quiet()
    return e.defaultPrevented
  }
  const dropOn = async (el: Element, ...files: File[]) => {
    const dataTransfer = new DataTransfer()
    for (const file of files) dataTransfer.items.add(file)
    for (const kind of ["dragenter", "dragover", "drop"])
      el.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer }))
    await quiet()
  }
  const drop = (...files: File[]) => dropOn($(".composer .box")!, ...files)
  const carry = carrying(post)
  const titles = () => names(".tray .text-card .title").join()
  const heldCount = () => $$(".tray .text-card").length
  const emptyTray = async () => {
    for (let key; (key = $(`.tray .text-card [aria-label^="${t("composer.removeNamed", { title: "" })}"]`));) {
      key.click()
      await quiet()
    }
  }
  const answer = () => post("/__fixture/answer", { method: "POST" })

  const pg = read(page)
  const dispose = render(
    () => (
      <Shell>
        <Show when={pg() === "chat"} fallback={<Home />}>
          <ChatPage />
        </Show>
        <AppToasts />
      </Shell>
    ),
    document.getElementById("root")!,
  )
  await quiet()
  registry.set(providers, [
    {
      id: ProviderId.make("harbor"),
      name: "Harbor",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "https://harbor.example/v1" } },
      models: [{ id: ModelId.make("tide-large") }, { id: ModelId.make("tide-small") }],
    },
  ])
  const tide = { provider: ProviderId.make("harbor"), model: ModelId.make("tide-large") }
  registry.set(agents, rolesOn({ [NARRATOR]: runs(tide, "narrate"), [AUTHOR]: runs(tide, "chat") }))
  registry.set(cards, [
    makeCardView({ id: CardId.make("ferry"), title: "雨夜渡口" }),
    makeCardView({ id: CardId.make("tower"), title: "雨中灯塔" }),
  ])
  await quiet()

  // Playground runs on no role's model: a line with none picked says so beside the box, and leads to its own menu.
  const models = () => names(".popup-list .item").join()
  $(".composer .setup")?.click()
  check(await until(() => models() === "tide-large,tide-small"), `a line without a model offers its menu: ${models()}`)
  await key({ key: "Escape" })
  check(await until(() => !models()), "and it closes")
  await quiet()

  // A long paste is a card; undo right after puts the words in the box; twenty lines are still the box's own.
  const scroll = (n: number) => Array.from({ length: n }, (_, i) => `第${i + 1}行潮汐记录`).join("\n")
  await type("请看：")
  check(!(await paste(scroll(20))), "twenty lines are left to the browser")
  check(!(await paste("雨".repeat(1000))), "a thousand characters are left to the browser")
  check(await paste(scroll(21)), "twenty-one lines are taken")
  check(line().value === "请看：" && $$(".tray .text-card").length === 1, "and stand in the tray, not the box")
  check(
    names(".text-card .title")[0] === "第1行潮汐记录",
    `named by the first line: ${names(".text-card .title").join(", ")}`,
  )
  check(await key({ key: "z", metaKey: true }), "undo right after the paste is the box's")
  check(line().value === `请看：${scroll(21)}` && !$(".text-card"), "the words are in the box after all")
  await type("请看：")
  await paste("潮".repeat(1001))
  named(t("composer.showText", { title: "潮".repeat(120) }))!.click()
  check(await until(() => $(".text-preview")?.textContent.trim().length === 1001), "a press shows the whole text")
  await key({ key: "Escape" })
  check(await until(() => !$(".text-preview:not([data-ending-style])")), "and Escape puts it away")
  line().focus()
  named(t("composer.expandNamed", { title: "潮".repeat(120) }))!.click()
  await quiet()
  check(line().value === `请看：${"潮".repeat(1001)}` && !$(".text-card"), "one key puts a card back in the box")
  await type("")

  // Files carried in from outside the page: let go anywhere on it they land in the box, which alone answers the drag, and
  // the line under it keeps its words and its place.
  const FIVE = { "a.txt": "一", "b.md": "# 二", "c.json": "{}", "d.yaml": "四: 4", "e.yml": "五: 5" }
  const frame = $(".composer .box")!
  const lit = () => ["dragging", "drag-reject", "foreign"].filter((k) => frame.hasAttribute(`data-${k}`)).join()
  const page0 = { x: innerWidth / 2, y: 160 }
  let landings = 0
  new MutationObserver(() => frame.hasAttribute("data-landed") && landings++).observe(frame, {
    attributeFilter: ["data-landed"],
  })
  check(!frame.contains(document.elementFromPoint(page0.x, page0.y)), "the page's own middle is not the box")
  await type("已有的话")
  for (const [where, at] of [
    ["the page", () => page0],
    ["the line", () => middleOf(line())],
    ["the foot", () => middleOf($(".composer .foot")!)],
  ] as const) {
    const stood = [frame.offsetHeight, line().offsetTop, $(".composer .foot")!.offsetTop].join()
    await carry.over(at(), FIVE)
    check(lit() === "dragging", `a drag over ${where} lights the box: ${lit()}`)
    check(
      [frame.offsetHeight, line().offsetTop, $(".composer .foot")!.offsetTop].join() === stood,
      `and moves nothing in it, over ${where}`,
    )
    const before = landings
    await carry.drop(at(), FIVE)
    check(await until(() => heldCount() === 5), `five files let go over ${where} land: ${titles()}`)
    check(line().value === "已有的话" && lit() === "", `the line keeps its words, the drag is over: ${lit()}`)
    await quiet()
    check(
      landings === before + 1 && !frame.hasAttribute("data-landed"),
      `the box says so once over ${where}: ${landings - before}`,
    )
    await emptyTray()
  }
  const dataTransfer = new DataTransfer()
  dataTransfer.items.add(new File(["一"], "a.txt"))
  for (const [kind, on] of [
    ["dragenter", true],
    ["dragleave", false],
  ] as const) {
    document.body.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer }))
    await quiet()
    check((lit() === "dragging") === on, `the box is lit only until the file is taken away: ${kind} ${lit()}`)
  }

  // What a system calls a file is not what says whether it is taken: that is its name.
  for (const on of [frame, line(), document.body]) {
    await dropOn(
      on,
      new File(["a: 1"], "odd.yaml", { type: "application/octet-stream" }),
      new File(["{}"], "odd.json", { type: "" }),
      new File(["#"], "odd.md", { type: "application/x-yaml" }),
    )
    check(titles() === "odd.yaml,odd.json,odd.md", `by name, on ${on.tagName}: ${titles()}`)
    await emptyTray()
  }

  // What the line cannot take is told by the box while it is still in the air, and in words once it is let go.
  await carry.over(page0, { "photo.jpg": "x" })
  check(lit().includes("foreign"), `a photo is turned away as it is dragged: ${lit()}`)
  await carry.drop(page0, { "photo.jpg": "x" })
  check(await until(() => document.body.textContent.includes(t("composer.fileKind"))), "and in words")
  await carry.drop(page0, { ...FIVE, "f.txt": "六", "g.txt": "七", "h.txt": "八" })
  check(await until(() => heldCount() === 8), `eight fill the line: ${titles()}`)
  await carry.over(page0, { "i.txt": "九" })
  check(lit().includes("drag-reject"), `a full line turns a ninth away: ${lit()}`)
  await carry.drop(page0, { "i.txt": "九" })
  check(await until(() => document.body.textContent.includes(t("composer.fileTooMany"))), "and says it is full")
  check(heldCount() === 8, "holding what it held")
  await emptyTray()

  // A card view is a document of its own; a file dragged over it is still the page's.
  const view = Object.assign(document.createElement("iframe"), { srcdoc: "<p>view</p>" })
  view.style.cssText = "position:fixed;inset:60px 0 auto;width:100%;height:200px;z-index:9"
  document.body.append(view)
  await quiet()
  check(
    document.elementFromPoint(page0.x, page0.y) === view,
    `the view is under the pointer: ${document.elementFromPoint(page0.x, page0.y)?.className} ${lit()} ${getComputedStyle(view).pointerEvents}`,
  )
  await carry.over({ x: page0.x, y: 20 }, FIVE)
  await carry.drop(page0, FIVE)
  check(await until(() => heldCount() === 5), `a file let go over a card's view lands: ${titles()}`)
  view.remove()
  await emptyTray()

  // A menu, a popover or a toast may stand over the middle of a tall box; the page is still in use, and the file the box's.
  await type(scroll(12))
  const over = Object.assign(document.createElement("div"), { popover: "manual", textContent: "a menu" })
  const { left, top, width, height } = frame.getBoundingClientRect()
  over.style.cssText = `inset:auto;margin:0;left:${left}px;top:${top}px;width:${width}px;height:${height}px`
  document.body.append(over)
  over.showPopover()
  const middle = middleOf(frame)
  check(document.elementFromPoint(middle.x, middle.y) === over, "a popover covers the middle of the box")
  await carry.over(page0, FIVE)
  check(lit() === "dragging", `the box still answers the drag: ${lit()}`)
  await carry.drop(page0, FIVE)
  check(await until(() => heldCount() === 5), `and takes the files: ${titles()}`)
  over.remove()
  await emptyTray()
  await type("")

  // A picture from SillyTavern goes with the line as the card inside it; one with no card in it is only a picture.
  const V3 = { spec: "chara_card_v3", spec_version: "3.0", data: { name: "雨夜渡口", first_mes: "「上船吧。」" } }
  await carry.over(page0, { "渡口.png": pngOf() })
  check(lit() === "dragging", `a picture may have a card in it: ${lit()}`)
  await carry.drop(page0, { "渡口.png": pngOf(tEXt("chara", cardText({ old: true })), tEXt("ccv3", cardText(V3))) })
  check(await until(() => titles() === "渡口.json"), `its card is a text of the line: ${titles()}`)
  named(t("composer.showText", { title: "渡口.json" }))!.click()
  check(await until(() => $(".text-preview")?.textContent === JSON.stringify(V3)), "whole, as the picture had it")
  await key({ key: "Escape" })
  await until(() => !$(".text-preview:not([data-ending-style])"))
  await emptyTray()
  await carry.drop(page0, { "photo.png": pngOf() })
  check(await until(() => document.body.textContent.includes(t("composer.fileNoCard"))), "a plain picture is refused")
  check(heldCount() === 0, "and not held")
  await type("请看：")
  await type("")

  // Files: plain text of the kinds the contract takes, read as UTF-8.
  await drop(new File(["title: 旧卡\n"], "old-card.yaml"))
  check(
    names(".text-card .title").join() === "old-card.yaml",
    `a dropped file is a card: ${names(".text-card .title").join(", ")}`,
  )
  await drop(new File(["a\0b"], "nul.txt"))
  check(await until(() => document.body.textContent.includes(t("composer.fileNotText"))), "a NUL is refused in words")
  check($$(".text-card").length === 1, "and is not held")

  // An Agent's line: `@` names an object, `/` at the head of a line sets the turn.
  const modes = () => $$('.composer .tools [role="radio"]')
  await type("@")
  check(!$(".prompt-pop-list"), "a playground line has no reference menu")
  await type("")
  modes()[1].click()
  await quiet()
  const rows = () => names(".prompt-pop-list .item .name")
  await type("对照@雨")
  check(await until(() => rows().length === 2), `@ lists what the name begins: ${rows().join(", ")}`)
  check(document.activeElement === line(), "the hand stays in the line")
  await key({ key: "ArrowDown" })
  await key({ key: "Enter" })
  check(line().value.startsWith("对照「雨中灯塔」"), `the name goes in as plain words: ${line().value}`)
  check(
    names(".tray .chip.ref").join() === `${t("composer.kindCard")}雨中灯塔`,
    `and beside it: ${names(".chip.ref").join(", ")}`,
  )
  await type("把这张旧卡改得更冷")
  check($$(".chip.ref").length === 1, "the reference is tied to no place in the line")
  await type("/")
  check(await until(() => rows().includes(t("composer.switchModel"))), `/ lists what it can do: ${rows().join(", ")}`)
  check(
    !$(".composer .tool-face.set") && !rows().some((r) => EFFORTS.some(([, key]) => r.includes(t(key)))),
    "how hard it thinks is its role's, not the line's",
  )

  // The model menu uses the shared Menu + createSelectController, opened via trigger or `/model`.
  await type("/model")
  await until(() => rows().length === 1)
  await key({ key: "Enter" })
  check(
    await until(() => $$(".popup-list .item").length === 3),
    `/model opens the shared Menu via controller: ${names(".popup-list .item").join(", ")}`,
  )
  $$(".popup-list .item")
    .find((r) => r.textContent.includes("tide-small"))!
    .click()
  check(await until(() => $(".composer .model-key")!.textContent.includes("tide-small")), "the pick is on the key")
  await quiet()
  // back on the main model: a named connection would be called over the network
  $(".composer .model-key")!.click()
  await until(() => $$(".popup-list .item").length === 3)
  $$(".popup-list .item")[0].click()
  check(
    await until(() => $(".composer .model-key")!.textContent.includes("tide-large")),
    "or goes back to the author's own",
  )
  await quiet()

  // The first line goes with all it holds; another written meanwhile waits, then goes by itself.
  await type("把这张旧卡改得更冷")
  await send()
  check(
    await until(() => registry.get(page) === "chat" && typeof registry.get(held)?.id === "number"),
    "it opens a chat",
  )
  await until(() => registry.get(turns).length === 1)
  const sent = registry.get(turns)[0]?.input
  check(
    sent?.attachments?.[0]?.name === "old-card.yaml" &&
      typeof sent.attachments[0].hash === "string" &&
      sent.attachments[0].text === undefined &&
      sent.refs?.[0]?.id === "tower",
    `the attachment lands as a CAS header with its reference: ${JSON.stringify(sent)}`,
  )
  check(
    names(".spoke .text-card .title").join() === "old-card.yaml" && $$(".spoke .chip.invocation").length === 1,
    "and are drawn on the bubble",
  )
  check(registry.get(running), "the turn is in flight")
  await type("再加一场潮汐")
  await send()
  check(line().value === "" && names(".tray .next .words").join() === "再加一场潮汐", "the next line waits in the tray")
  await type("还有")
  check(named(t("composer.send")) === null && named(t("composer.queue")) === null, "one line waits at a time")
  await answer()
  check(
    await until(() => registry.get(turns).length === 2 && !registry.get(waiting)),
    "the first turn landed, the waiting line is sent by itself",
  )
  check(line().value === "还有", "and what was being typed stays")
  await until(() => registry.get(turns)[1]?.status === "pending")
  await answer()
  check(await until(() => !registry.get(running)), "the second lands")
  await quiet()

  // Stop parks what waits: only the player sends it then.
  await type("第三句")
  await send()
  await type("第四句")
  await send()
  named(t("composer.stop"))!.click()
  check(await until(() => $(".tray .next[data-parked]") && !registry.get(running)), "a stop parks the waiting line")
  named(t("composer.nextBack"))!.click()
  await quiet()
  check(line().value === "第四句" && !$(".tray .next"), "which can go back in the box")
  await type("")

  // ↑ in the empty box, and a turn revised, bring back all that was sent.
  check(await key({ key: "ArrowUp" }), "the empty box takes ↑")
  const last = registry.get(turns).at(-1)!.input.text
  check(line().value === last, `and holds the line sent last: ${line().value} / ${last}`)
  await type("")
  $(`.spoke [aria-label="${t("app.reviseLine")}"]`)!.click()
  check(await until(() => $(".tray-item.revise")), "a sent line is revised in the box")
  await quiet()
  check(
    line().value === "把这张旧卡改得更冷" &&
      names(".tray .text-card .title").join() === "old-card.yaml" &&
      $$(".tray .chip.ref").length === 1,
    "with its text and its reference",
  )
  line().focus()
  await key({ key: "Escape" })
  check(!$(".tray-item.revise") && !$(".tray .text-card") && line().value === "", "and Escape gives it up whole")

  // A passage selected in the reply is quoted into the tray.
  const passage = $$(".chat-flow p").find((p) => p.textContent.includes("灯塔在雨里"))!
  const range = document.createRange()
  range.selectNodeContents(passage)
  getSelection()!.removeAllRanges()
  getSelection()!.addRange(range)
  check(await until(() => $(".quote-pop button")), "a selection offers to quote it")
  await quiet()
  $(".quote-pop button")!.click()
  await quiet()
  check(
    names(".tray .text-card.quote .title")[0]?.startsWith("灯塔在雨里") && document.activeElement === line(),
    "the passage is in the tray and the hand in the line",
  )
  check(await until(() => !$(".quote-pop")), "and the key is gone")
  dispose()

  // The story's: one row at rest, the card's format keys above it once the hand is in it, the note from the `+` menu.
  registry.set(
    card,
    makeCardView({
      id: CardId.make("ferry"),
      layer: {
        format: [
          { id: "say", label: "「」", text: "「", after: "」", from: "card" },
          { id: "act", label: "**", text: "*", after: "*", from: "card" },
        ],
      },
    }),
  )
  registry.set(stories, {
    current: StoryId.make(1),
    stories: [makeStoryRow({ id: StoryId.make(1), card: CardId.make("ferry"), updated: 0, turns: 1 })],
  })
  registry.set(log, Log.of({ nodes: [timelineNode(0, null, "雨夜的渡口。")], head: timelineNode(0, null, "").id }))
  registry.set(composition, emptyDraft())
  const stop = render(
    () => (
      <div class="app" style={{ position: "fixed", inset: "0", display: "flex", "flex-direction": "column" }}>
        <div style={{ flex: "1" }} />
        <Composer />
      </div>
    ),
    document.getElementById("root")!,
  )
  await quiet()
  const formatTray = () => $(".composer .format-bar")!.closest(".tray-item")!
  const format = () => $$(".composer .format-bar .format-key")
  const boxed = () => $(".composer .box")!.getBoundingClientRect()
  const rest = boxed()
  check(
    [line(), named(t("composer.snippets"))!, $(".composer .send")!].every((el) => {
      const { top, bottom } = el.getBoundingClientRect()
      return Math.abs(top - rest.top - (rest.bottom - bottom)) < 1 && bottom - top + 8 <= rest.height + 1
    }),
    `at rest the story's box is one row, \`+\`, the line and Send on it: ${rest.height}`,
  )
  check(
    format().length === 2 && formatTray().classList.contains("closed") && document.activeElement !== line(),
    "the format bar stays collapsed at rest before focus",
  )
  const noteEntry = () => $$("#snippets .item").find((i) => i.textContent.includes(t("composer.note")))
  const noteClosed = () => $("textarea.note")!.closest(".tray-item")!.classList.contains("closed")
  line().focus()
  named(t("composer.snippets"))!.click()
  await until(() => !formatTray().classList.contains("closed") && noteEntry())
  noteEntry()?.click()
  check(
    !noteClosed() && formatTray().classList.contains("closed"),
    "the format keys go in the update the note comes in",
  )
  await until(() => document.activeElement?.matches("textarea.note"))
  named(t("composer.closeNote"))!.click()
  await quiet()
  await type("她说")
  check(
    await until(() => !formatTray().classList.contains("closed") && format().every((k) => k.checkVisibility())),
    "focusing and typing opens the format bar above the input",
  )
  await until(() => Math.abs(format()[0].getBoundingClientRect().top - boxed().top - 8) < 1)
  check(boxed().bottom === rest.bottom && boxed().height > rest.height, "the box grows upward, the line stays put")
  format()[0].click()
  await quiet()
  check(line().value === "她说「」" && line().selectionStart === 3, `a format key writes at the caret: ${line().value}`)
  check(noteClosed(), "the note stands closed until it is asked for")
  named(t("composer.snippets"))!.click()
  check(await until(() => !!noteEntry()), "the + menu lists the out-of-character note entry")
  noteEntry()!.click()
  check(await until(() => document.activeElement?.matches("textarea.note")), "picking note opens it, the hand in it")
  await quiet()
  await paste(scroll(30))
  check(registry.get(composition).attachments.length === 1, "a story's line carries texts too")
  await carry.drop({ x: innerWidth / 2, y: 100 }, { "tide.md": "# 潮汐" })
  check(
    await until(() => registry.get(composition).attachments[1]?.name === "tide.md"),
    "and files let go over its page",
  )
  updateComposition({ attachments: registry.get(composition).attachments.slice(0, 1) })
  await quiet()
  registry.set(stage, "narrate")
  await quiet()
  line().focus()
  await send()
  check(
    registry.get(queued)?.line.text === "她说「」" && registry.get(queued)?.line.attachments.length === 1,
    "a story's line waits for its turn whole",
  )
  registry.set(queued, null)
  registry.set(stage, null)
  stop()
})
