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
import { composition, emptyDraft, queued } from "../src/composition.ts"
import { AppToasts } from "../src/toast.tsx"
import { Home } from "../src/home.tsx"
import { t } from "../src/i18n.ts"
import { cards, providers, routing, stories } from "../src/library.ts"
import { Shell } from "../src/shell.tsx"
import { page } from "../src/tab-state.ts"
import { log, stage } from "../src/turn-state.ts"
import { makeCardView, makeStoryRow, timelineNode } from "./fixtures.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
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
  const drop = async (...files: File[]) => {
    const dataTransfer = new DataTransfer()
    for (const file of files) dataTransfer.items.add(file)
    for (const kind of ["dragenter", "dragover", "drop"])
      $(".composer .box")!.dispatchEvent(new DragEvent(kind, { bubbles: true, cancelable: true, dataTransfer }))
    await quiet()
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
  registry.set(routing, { default: { provider: ProviderId.make("harbor"), model: ModelId.make("tide-large") } })
  registry.set(cards, [
    makeCardView({ id: CardId.make("ferry"), title: "雨夜渡口" }),
    makeCardView({ id: CardId.make("tower"), title: "雨中灯塔" }),
  ])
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

  // Files: plain text of the kinds the contract takes, read as UTF-8.
  await drop(new File(["title: 旧卡\n"], "old-card.yaml"))
  check(
    names(".text-card .title").join() === "old-card.yaml",
    `a dropped file is a card: ${names(".text-card .title").join(", ")}`,
  )
  await drop(new File(["a\0b"], "nul.txt"))
  check(await until(() => document.body.textContent.includes(t("composer.fileNotText"))), "a NUL is refused in words")
  await drop(new File(["x"], "face.png"))
  check(await until(() => document.body.textContent.includes(t("composer.fileKind"))), "a picture is refused in words")
  check($$(".text-card").length === 1, "and neither is held")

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
  await type("/high")
  await until(() => rows().length === 1)
  await key({ key: "Enter" })
  check(line().value === "" && $$(".composer .tool-face.set").length === 1, "an effort picked shows in the foot")
  await type("/auto")
  await until(() => rows().length === 1)
  await key({ key: "Enter" })
  check($$(".composer .tool-face.set").length === 2, "so does auto-apply")
  named(t("composer.autoApplyOff"))!.click()
  await quiet()
  check($$(".composer .tool-face.set").length === 1, "whose own key turns it off")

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
  check(await until(() => $(".composer .model-key")!.textContent.includes("tide-large")), "or follows the main one")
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
  const finger = (type: string) =>
    line().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId: 7 }))
  finger("pointerdown")
  check(await until(() => !formatTray().classList.contains("closed")), "a finger opens the format bar as it presses")
  finger("pointercancel")
  check(
    (await until(() => formatTray().classList.contains("closed"))) && document.activeElement !== line(),
    "and a press that was a scroll gives it back",
  )
  await type("她说")
  check(
    await until(() => !formatTray().classList.contains("closed") && format().every((k) => k.checkVisibility())),
    "focusing and typing opens the format bar above the input",
  )
  await until(() => Math.abs(format()[0].getBoundingClientRect().top - boxed().top - 4) < 1)
  check(boxed().bottom === rest.bottom && boxed().height > rest.height, "the box grows upward, the line stays put")
  format()[0].click()
  await quiet()
  check(line().value === "她说「」" && line().selectionStart === 3, `a format key writes at the caret: ${line().value}`)
  check($(".composer .tray-item.closed textarea.note"), "the note stands closed until it is asked for")
  named(t("composer.snippets"))!.click()
  check(
    await until(() => $$("#snippets .item").some((i) => i.textContent.includes(t("composer.note")))),
    "the + menu lists the out-of-character note entry",
  )
  $$("#snippets .item")
    .find((i) => i.textContent.includes(t("composer.note")))!
    .click()
  check(await until(() => document.activeElement?.matches("textarea.note")), "picking note opens it, the hand in it")
  await quiet()
  await paste(scroll(30))
  check(registry.get(composition).attachments.length === 1, "a story's line carries texts too")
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
