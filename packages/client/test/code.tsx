// Fenced code in a real browser (code.tsx through prose.tsx): the tokens give the text back and colour it, a long line
// scrolls inside its block in a narrow column, the copy key answers the agent bridge by its name and flashes a check,
// a diff's wash spans the block, and a block that streams keeps its one Code (its key, its nodes) from its first line
// to its last while its newest characters blur in, in a free-standing block and in the reader's prose alike.
import { render } from "@solidjs/web"
import { createAgent } from "@ui-sdk/solid/agent"
import { createSignal, flush } from "solid-js"
import { Code } from "../src/code.tsx"
import { t } from "../src/i18n.ts"
import { Prose } from "../src/prose.tsx"
import "../src/app.css"
import { runBrowserFixture } from "./fixture-runner.ts"
import { until } from "./settle.ts"

const YAML = "name: 阿青 # who\nage: 12\nopening: |\n  " + "夜很长。".repeat(40) + "\n"
const DIFF = "@@ -1 +1 @@\n-old line\n+new line\n same"

runBrowserFixture(async ({ check }) => {
  const copies: string[] = []
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void copies.push(text) },
  })
  const agent = createAgent({ allow: () => true })
  const root = document.getElementById("root")!
  const column = (child: () => unknown) => {
    const host = document.createElement("div")
    host.style.cssText = "width: 320px; display: flex; flex-direction: column; gap: 12px"
    root.appendChild(host)
    const dispose = render(child as never, host)
    flush()
    return { host, dispose }
  }

  // 1. A YAML card and a bare diff in a narrow column
  const still = column(() => (
    <>
      <Code text={YAML} lang="yaml" />
      <Code text={DIFF} lang="diff" chrome={false} />
    </>
  ))
  const [yaml, diff] = [...still.host.querySelectorAll<HTMLElement>(".code")]
  const yamlPre = yaml.querySelector("pre")!
  check(yaml.querySelector("pre > code")?.textContent === YAML, "the tokens give the YAML back as written")
  check(
    [...yaml.querySelectorAll(".t-key")].map((e) => e.textContent).join() === "name,age,opening",
    "the YAML's keys are marked",
  )
  check(yaml.querySelector(".t-comment")?.textContent === "# who", "the YAML's comment is marked")
  check(yaml.querySelector(".code-lang")?.textContent === "yaml", "the head names the language as written")
  check(
    yaml.getBoundingClientRect().width <= 320 && yamlPre.scrollWidth > yamlPre.clientWidth,
    `a long line scrolls inside the block, not the column: ${yaml.getBoundingClientRect().width} ${yamlPre.scrollWidth}/${yamlPre.clientWidth}`,
  )
  check(
    getComputedStyle(yamlPre).fontFamily !== getComputedStyle(yaml.querySelector(".code-head")!).fontFamily,
    "mono only in the pre",
  )
  check(
    getComputedStyle(yaml.querySelector(".t-key")!).color !== getComputedStyle(yamlPre).color,
    "a key is drawn in its own colour",
  )
  check(!diff.querySelector(".code-head, button"), "chrome off: no head, no key")
  const add = diff.querySelector<HTMLElement>(".t-add")
  const diffPre = diff.querySelector("pre")!
  check(
    add?.textContent === "+new line" && add.getBoundingClientRect().width >= diffPre.clientWidth - 1,
    `a diff's added line is washed across the block: ${add?.getBoundingClientRect().width} of ${diffPre.clientWidth}`,
  )

  // 2. The copy key, through the agent bridge by its name
  const key = yaml.querySelector<HTMLButtonElement>(".code-head button")!
  const glyph = () => key.querySelector("svg [data-l='back'] path")?.getAttribute("d")
  const idle = glyph()
  const pressed = await agent.act({ steps: [{ ref: t("code.copyLang", { lang: "yaml" }), action: "press" }] })
  check(pressed.ok, `the copy key is pressed by its name: ${JSON.stringify(pressed)}`)
  await until(() => copies.length === 1)
  check(copies[0] === YAML, "the key copies the block's text")
  await until(() => glyph() !== idle, 2000)
  check(glyph() !== idle, "the key turns into a check")
  await until(() => glyph() === idle, 4000)
  check(glyph() === idle, "and back")
  still.dispose()
  still.host.remove()

  // 3. A free-standing block that streams: one key, its nodes kept, the newest characters blurring in
  const SCRIPT = 'const answer = `${40 + 2}`\nconsole.log("done") // ok\n'
  const [text, setText] = createSignal("")
  const [live, setLive] = createSignal(true)
  const streaming = column(() => <Code text={text()} lang="ts" live={live()} />)
  const liveKey = streaming.host.querySelector("button")
  const nodes = () => streaming.host.querySelector("pre > code")!
  let firstSpan: Element | null = null
  let kept = true
  let blurred = false
  for (let i = 1; i <= SCRIPT.length; i++) {
    setText(SCRIPT.slice(0, i))
    flush()
    if (i === 6) firstSpan = nodes().firstElementChild
    if (i > 6 && nodes().firstElementChild !== firstSpan) kept = false
    if (nodes().textContent !== SCRIPT.slice(0, i))
      check(false, `streaming text drawn whole at ${i}: ${nodes().textContent}`)
    blurred ||= !!nodes().querySelector(".prose-in")
  }
  check(streaming.host.querySelector("button") === liveKey, "the key is the same key every frame")
  check(kept && firstSpan?.textContent === "const", "a settled token keeps its node as the text grows")
  check(blurred, "the newest characters blur in")
  check(nodes().querySelector(".t-string")?.textContent === "`", "a template literal opens as a string")
  setLive(false)
  flush()
  check(nodes().textContent === SCRIPT, "written out, the text stays")
  const livePress = await agent.act({ steps: [{ ref: t("code.copyLang", { lang: "ts" }), action: "press" }] })
  await until(() => copies.length === 2)
  check(livePress.ok && copies[1] === SCRIPT, "the streamed block copies its text")
  streaming.dispose()
  streaming.host.remove()

  // 4. A long block that streams is coloured in the frame its text comes in, and only its tail is touched
  const LINE = "export const add = (a: number) => a + 1 // ok\n"
  const LONG = LINE.repeat(440) // 20 KB
  const MORE = "/* over\n two lines */\n" + LINE.repeat(3)
  const [long, setLong] = createSignal(LONG)
  const [writing, setWriting] = createSignal(true)
  const block20k = column(() => <Code text={long()} lang="ts" live={writing()} />)
  const code = block20k.host.querySelector("pre > code")!
  const settledNodes = [...code.childNodes].slice(0, -20)
  const chosen = settledNodes[200].firstChild!
  getSelection()!.setBaseAndExtent(chosen, 0, chosen, chosen.textContent!.length)
  const selected = getSelection()!.toString()
  let coloured = true
  let longBlurred = false
  for (let i = 3; i <= MORE.length; i += 3) {
    setLong(LONG + MORE.slice(0, i))
    flush()
    if (code.textContent !== LONG + MORE.slice(0, i)) check(false, `the long block is drawn whole at ${i}`)
    if (i < 20 && !code.lastElementChild!.matches(".t-comment")) coloured = false
    longBlurred ||= !!code.lastElementChild!.querySelector(".prose-in")
  }
  check(coloured, "a comment opened at the end of a long block is a comment in that frame")
  check(longBlurred, "a long block's newest characters blur in too")
  check(
    settledNodes.every((node, i) => code.childNodes[i] === node),
    "a long block's finished lines keep their nodes",
  )
  check(
    selected.length > 0 && getSelection()!.toString() === selected && getSelection()!.anchorNode === chosen,
    `what the reader selected in it stays selected: ${selected}`,
  )
  setLong(LONG + MORE)
  setWriting(false)
  flush()
  check(code.textContent === LONG + MORE && code.childNodes[0] === settledNodes[0], "written out, it stands as it was")
  block20k.dispose()
  block20k.host.remove()

  // 5. The reader's prose: a fence streamed after a line keeps one Code, and a fence in a landed text is one too
  const REPLY = '改好了：\n\n```json\n{"hp": 3, "name": "阿青"}\n```\n\n收尾。'
  const [reply, setReply] = createSignal("")
  const [open, setOpen] = createSignal(true)
  const prose = column(() => <Prose text={reply()} open={open()} />)
  let block: Element | null = null
  let blockKey: Element | null = null
  let same = true
  for (let i = 1; i <= REPLY.length; i++) {
    setReply(REPLY.slice(0, i))
    flush()
    const now = prose.host.querySelector(".code")
    if (!block && now && REPLY.slice(0, i).includes("{")) {
      block = now
      blockKey = now.querySelector("button")
    } else if (block && (now !== block || now.querySelector("button") !== blockKey)) same = false
  }
  setOpen(false)
  flush()
  const landed = prose.host.querySelector(".code")
  check(block !== null && same && landed === block, "the streamed fence is one Code from its first line to its last")
  check(landed?.querySelector(".code-lang")?.textContent === "json", "its head names the fence's language")
  check(
    [...(landed?.querySelectorAll(".t-key") ?? [])].map((e) => e.textContent).join() === '"hp","name"',
    "its keys are marked",
  )
  check(
    [...prose.host.querySelectorAll("p")].map((p) => p.textContent).join("|") === "改好了：|收尾。",
    "the prose around it is prose",
  )
  prose.dispose()
  prose.host.remove()

  const story = column(() => <Prose text={"他念出咒语：\n```\n以火之名\n```"} />)
  const spell = story.host.querySelector(".code")
  check(
    spell?.querySelector("pre > code")?.textContent === "以火之名" &&
      spell.querySelector(".code-lang")?.textContent === "",
    "a fence in a landed narration without a language is a plain block with its key",
  )
  check(
    story.host.querySelector("button")?.getAttribute("aria-label") === t("code.copy"),
    "a block without a language is copied by the plain name",
  )
  story.dispose()
  story.host.remove()
})
