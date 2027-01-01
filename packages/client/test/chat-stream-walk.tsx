// Replay stream frames through the real fold while the user browses an older turn.
import { render } from "@solidjs/web"
import { Show, flush } from "solid-js"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatStreamEvent, ChatRunView } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { foldChatRun } from "@effect-tavern/runtime/src/chat-fold.ts"
import { ModelId, NodeId, ProviderId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { registry } from "../src/atom.ts"
import { read } from "../src/bridge.ts"
import { ChatCalls } from "../src/chat-inspect.tsx"
import { ChatPage } from "../src/chat-reader.tsx"
import { held, live, type Ask } from "../src/chat-state.ts"
import { t } from "../src/i18n.ts"
import { Shell } from "../src/shell.tsx"
import { page, tabs } from "../src/tab-state.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { tracked, until } from "./settle.ts"
import "../src/app.css"

const mulberry32 = (seed: number) => () => {
  let n = (seed += 0x6d2b79f5)
  n = Math.imul(n ^ (n >>> 15), n | 1)
  n ^= n + Math.imul(n ^ (n >>> 7), n | 61)
  return ((n ^ (n >>> 14)) >>> 0) / 4294967296
}
const id = StoryId.make(1)
const runId = RunId.make("walk")
const node = NodeId.make(2)
const source = "```js\nif (a)\n    b()\n```\n\n- one\n  - two\n\n" + "A paragraph of the earlier reply.\n\n".repeat(42)
const old: ChatTurn = {
  id: NodeId.make(0),
  parent: null,
  input: { text: "", note: "Saved note" },
  status: "failed",
  run: {
    provider: ProviderId.make("fixture"),
    model: ModelId.make("test"),
    windowCeiling: null,
    hasSystemPrompt: false,
    activeTools: ["docs_read"],
  },
  stats: { steps: 2, ms: 400, usage: { input: 12345, output: 100, cacheRead: 123, cacheWrite: 0 } },
  fault: { code: "upstream", message: "bad request", requestId: "sample-id", body: "context limit", status: 400 },
  steps: [
    {
      parts: [
        { type: "reasoning", text: "Look up the rule" },
        {
          type: "tool-call",
          call: {
            toolCallId: "history",
            name: "docs_read",
            input: { id: "test" },
            status: "completed",
            output: { storage: "inline", value: "result" },
          },
        },
        { type: "text", text: source },
      ],
    },
  ],
}
const pending: ChatTurn = { id: node, parent: old.id, input: { text: "Try it" }, status: "pending", steps: [] }
const ask: Ask = {
  ask: "review",
  runId,
  question: {
    kind: "choice",
    toolCallId: "tool",
    items: [{ id: "style", question: "Pick a style?", options: [{ id: "a", label: "Warm" }] }],
  },
}
const at = { node, step: 0 }
const tool = { ...at, part: 1, toolCallId: "tool", name: "ask_user" }
const frame = () => new Promise(requestAnimationFrame)
const element = (selector: string) => document.querySelector<HTMLElement>(selector)!
const key = (label: string) => element(`button[aria-label="${label}"]`)
runBrowserFixture(async ({ check }) => {
  const answers: boolean[] = []
  let firstLine: string | undefined
  globalThis.fetch = tracked(async (input, init) => {
    if (typeof input === "string" && input.endsWith("/answers") && typeof init?.body === "string") {
      const parsed = JSON.parse(init.body) as { answers?: Record<string, unknown> }
      answers.push(Object.keys(parsed.answers ?? {}).length > 0)
    }
    if (typeof input === "string" && input.includes("/commands?") && typeof init?.body === "string") {
      firstLine = JSON.parse(init.body).input.text
      return Response.json({ code: "no-model", message: "missing" }, { status: 409 })
    }
    if (input === "/api/chats/1") return new Response(null, { status: 404 })
    if (input === "/api/drafts/d2") return Response.json({ code: "not-found", message: "gone" }, { status: 404 })
    return Response.json([])
  })
  registry.set(tabs, { list: [{ id: 0, chat: id, story: null, card: null, page: "chat", under: [] }], active: 0 })
  registry.set(held, {
    id,
    log: L.of({ nodes: [old, { ...old, id: NodeId.make(1) }, pending], head: node }),
    settings: {},
    revision: null,
    inherited: null,
  })
  const pg = read(page)
  const calls = () => {
    const p = pg()
    return typeof p === "object" && "calls" in p && p
  }
  const dispose = render(
    () => (
      <Shell>
        <ChatPage />
        <Show when={calls()}>{(p) => <ChatCalls node={p().calls} />}</Show>
      </Shell>
    ),
    document.getElementById("root")!,
  )
  await frame()
  const viewport = element(".chat-main .scroll")
  const history = "#chat-node-0"
  const head = () => element(history + " .chat-chain > .head")
  const gap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
  await frame()
  check(
    gap() < 2 && viewport.scrollTop > 120,
    `a long conversation starts at its live edge ${viewport.scrollTop}/${gap()}`,
  )
  const box = element(".chat-composer .box")
  const area = element(".chat-composer textarea") as HTMLTextAreaElement
  const typeLine = async (value: string) => {
    area.value = value
    area.dispatchEvent(new Event("input", { bubbles: true }))
    await frame()
    await frame()
  }
  const clear = () => element("#chat-node-2").getBoundingClientRect().bottom <= box.getBoundingClientRect().top
  await typeLine("a line\n".repeat(7))
  check(gap() < 2 && clear(), `a tall line leaves the last turn in view above it ${gap()}`)
  await typeLine("")
  check(gap() < 2 && clear(), "and gives the room back")
  const raise = () => {
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }))
    viewport.scrollTop = 80
    viewport.dispatchEvent(new Event("scroll"))
    flush()
  }
  raise()
  head().click()
  await frame()
  for (const row of document.querySelectorAll<HTMLElement>(history + " .chat-tool > .head")) row.click()
  await frame()
  for (const selector of [".said", ".chat-think", ".io pre", ".chat-failure"]) {
    const target = element(history + " " + selector)
    check(target && getComputedStyle(target).userSelect === "text", selector + " is selectable")
  }
  check(
    element(history).innerText.includes("Saved note") && element(history).innerText.includes("context limit"),
    "note-only input and upstream body survive",
  )
  key(t("chat.snapshot")).click()
  await frame()
  check(element(".chat-snapshot")?.innerText.includes(t("chat.set.model")), "the summary names the model that ran")
  key(t("chat.snapshot")).click()
  await frame()
  key(t("chat.supply")).click()
  await frame()
  const prose = () => element(history + " > textarea.editor") as HTMLTextAreaElement
  check(
    prose()?.value === source.trim() &&
      prose().scrollHeight <= prose().clientHeight + 1 &&
      !element(history + " > .prose"),
    "a reply is rewritten in place, in its own Markdown, all of it in view",
  )
  prose().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  await frame()
  check(!prose() && element(history).innerText.includes("A paragraph of the earlier reply."), "Escape leaves the reply")
  raise()
  head().click()
  await frame()
  const top = viewport.scrollTop
  key(t("chat.calls")).click()
  check(
    await until(() => element(".chat-calls .sums")?.textContent?.includes("12,345")),
    "usage survives call eviction",
  )
  element(".chat-calls .siblings button:last-child").click()
  await frame()
  element(".chat-calls header button").click()
  await frame()
  check(
    viewport.scrollTop === top && head().ariaExpanded === "true",
    `back preserves position and expanded work ${top}->${viewport.scrollTop} ${head().ariaExpanded}`,
  )
  head().click()
  await frame()
  for (let seed = 1; seed <= 52; seed++) {
    const random = mulberry32(seed)
    let view: ChatRunView = { turn: pending }
    const push = (e: ChatStreamEvent, asks: Ask[] = []) => {
      view = foldChatRun(view, e)
      registry.set(live, { runId, view, asks })
      flush()
      check(
        document.querySelectorAll(".chat-turn .turn-status-text").length <= 1,
        `seed ${seed} has only one live label`,
      )
    }
    const browse = () => {
      const r = random()
      if (r < 0.3) raise()
      else if (r < 0.6) head().click()
      else if (r < 0.8) element(".latest")?.click()
      else viewport.scrollTop = viewport.scrollHeight
      flush()
    }
    for (let i = 0; i < 1 + random() * 4; i++) {
      push({ ...at, kind: "reasoning", part: 0, text: "Read " })
      browse()
    }
    const liveHead = () => element(`#chat-node-${node} .chat-chain > .head`)
    if (seed === 1) {
      check(liveHead().ariaExpanded === "false", "streaming reasoning starts collapsed")
      liveHead().click()
      await frame()
    }
    push({ ...tool, kind: "tool-input" })
    browse()
    push({ ...tool, kind: "tool-call", input: { items: ask.question.items } })
    push({ ...at, kind: "tool-start", toolCallId: "tool" }, [ask])
    await frame()
    if (seed === 1) check(liveHead().ariaExpanded === "true", "question preserves expanded reasoning")
    check(!element(".turn-status-text") && element(".chat-choice"), `seed ${seed} waits quietly`)
    const pick = random() < 0.5
    if (pick) {
      element(".chat-choice .option").click()
      flush()
      element(".chat-choice .primary").click()
    } else {
      element(".chat-choice .ghost").click()
    }
    await frame()
    check(answers.at(-1) === pick, `seed ${seed} sends the chosen decision`)
    push({
      ...at,
      kind: "tool-end",
      call: {
        name: tool.name,
        toolCallId: "tool",
        input: { items: ask.question.items },
        status: "completed",
        output: {
          storage: "inline",
          value: { kind: "choice", answers: pick ? { style: { selected: ["a"] } } : {} },
        },
      },
    })
    raise()
    const original = viewport.scrollTop
    push({ node, step: 1, kind: "text", part: 0, text: "Reply\n\n".repeat(12) })
    await frame()
    check(
      !element(".chat-choice, .chat-status") && viewport.scrollTop === original,
      `seed ${seed} leaves the reader in place`,
    )
    if (seed === 1) {
      check(liveHead().ariaExpanded === "true", "the reply leaves manually expanded work open")
      liveHead().click()
      await frame()
    }
    element(".latest").click()
    check(gap() < 2, `seed ${seed} returns to the live edge`)
  }
  check(answers.length === 52, "each question answered once")
  const save = (id: string, prior?: string) => ({
    type: "tool-call" as const,
    call: {
      name: "cards_draft",
      toolCallId: id,
      status: "completed" as const,
      draftId: id,
      input: { summary: "Saved", ...(prior ? { edit: { draft: prior } } : { card: { id: "lamp" } }) },
      output: {
        storage: "inline" as const,
        value: { draft: { title: "Lamp", card: "lamp" }, ...(prior && { replaced: prior }) },
      },
    },
  })
  registry.set(live, {
    runId,
    asks: [],
    view: { turn: { ...pending, steps: [{ parts: [save("d1"), save("d2", "d1")] }] } },
  })
  await frame()
  check(
    document.querySelectorAll(".chat-draft").length === 1 &&
      document.querySelectorAll(".chat-draft .preview").length === 1,
    "a run that revised its own draft shows the one it ended on",
  )
  check(element(".chat-draft:last-child strong")?.textContent === "Lamp", "the revision names its card")
  element(".chat-draft .preview").click()
  check(
    await until(() => element(".chat-draft:last-child .state")?.textContent === t("chain.withdrawn")),
    "a missing draft retires on preview",
  )
  registry.set(live, null)
  const grant = {
    conversationId: StoryId.make(10),
    nodeId: old.id,
    boundAt: 0,
    phase: "narrate",
    frozenEvidence: {
      request: {
        phase: "narrate",
        wrap: false,
        messageCount: 0,
        roleCounts: {},
        totalChars: 0,
        messages: [],
        toolNames: [],
      },
    },
  }
  const lookInto = () =>
    [...document.querySelectorAll<HTMLButtonElement>(history + " .chat-failure button")].find(
      (b) => b.textContent === t("chat.incident"),
    )
  lookInto()!.click()
  check(
    await until(() => document.body.innerText.includes(t("chat.incidentFailed"))),
    "an analysis the server cannot open says so",
  )
  registry.set(held, { ...registry.get(held)!, settings: { mode: "agent" }, grant })
  await frame()
  check(
    !!element(history + " .chat-failure") && !lookInto(),
    "a failed turn of an analysis is not analyzed in its turn",
  )
  registry.set(held, { ...registry.get(held)!, log: L.of<ChatTurn>() })
  await frame()
  check(
    element(".chat-incident").innerText.includes(t("settings.stageNarrate")) && !!element(".chat-evidence"),
    "the story failure stays in view before analysis",
  )
  check(
    firstLine === undefined && element(".chat-incident .primary").textContent === t("app.chooseModel"),
    "without a model nothing is sent, and the evidence offers the setting",
  )
  check(
    !document.querySelector('.chat-composer .tools [role="radio"]') &&
      element(".chat-head .chat-mode-badge").getAttribute("data-mode") === "agent",
    "0-turn incident chat has no draft mode toggle and shows agent badge",
  )
  element(".chat-settings-key").click()
  await frame()
  const incidentModes = document.querySelectorAll<HTMLButtonElement>('.chat-mode [role="radio"]')
  check(
    incidentModes[1]?.getAttribute("aria-checked") === "true" && incidentModes[0]?.disabled === true,
    "0-turn incident chat is born locked in agent mode",
  )
  element(`.side-drawer [aria-label="${t("common.close")}"]`).click()
  await until(() => !document.querySelector(".side-drawer"))
  element(".chat-incident .analyze").click()
  check(
    await until(() => element(".chat-failure button")?.textContent === t("app.chooseModel")),
    "a refused incident offers model settings",
  )
  check(firstLine === t("chat.analyzeLine"), "one click starts the incident investigation")
  dispose()
})
