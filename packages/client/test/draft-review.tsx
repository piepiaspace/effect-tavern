// A draft's card in the conversation (#377): one run of work shows the draft it ended on, its preview says what the
// draft comes to before the changes themselves, and opening an edit that takes something away says so in its question.
import { render } from "@solidjs/web"
import { For } from "solid-js"
import type { DraftView } from "@effect-tavern/runtime/src/catalog/drafts.ts"
import { diffValues } from "@effect-tavern/runtime/src/catalog/merge.ts"
import type { ChatLiveToolCall, ChatLiveTurn } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { Schema } from "effect"
import { chatIndex } from "../src/chat-index.ts"
import { ChatArtifacts } from "../src/chat-thought-chain.tsx"
import { ChatHistory } from "../src/chat-trace.tsx"
import { Confirm } from "../src/controls.tsx"
import { chooseLocale, t } from "../src/i18n.ts"
import { strayCorners } from "./corners.ts"
import { runBrowserFixture } from "./fixture-runner.ts"
import { overreach } from "./reach.ts"
import { quiet, tracked, until } from "./settle.ts"
import "../src/app.css"

const lore: Schema.Json[] = [
  { id: "tide", title: "潮信", text: "信".repeat(200), activation: "always" },
  { id: "town", title: "白沙镇", text: "镇".repeat(150), unlock: { any: [] } },
]
const shelved = {
  id: "ferry",
  title: "渡口",
  fiction: [
    { id: "ferryman", label: "老艄公", text: "篙".repeat(900) },
    { id: "guest", label: "夜渡客", text: "灯".repeat(320) },
  ],
  greetings: [
    { title: "候潮", text: "潮".repeat(2015) },
    { title: "夜航", text: "夜".repeat(800) },
    { title: "归岸", text: "岸".repeat(600) },
  ],
  lore,
  guard: [],
}
const cut = {
  ...shelved,
  fiction: [{ ...shelved.fiction[0], text: "篙".repeat(880) }],
  greetings: [{ title: "候潮", text: "潮".repeat(565) }, shelved.greetings[1]],
}
const grown = { ...shelved, lore: [...lore, { id: "lamp", title: "风灯", text: "灯".repeat(60) }] }
const view = (id: string, card: Schema.Json, edit: boolean, more: Partial<DraftView> = {}) =>
  ({
    draft: { id, card: "ferry", title: "渡口", summary: id, ...(edit && { base: { card: "ferry", revision: null } }) },
    card,
    ...(edit && { changes: diffValues(shelved, card), stale: false }),
    ...more,
  }) as unknown as DraftView
const traded = {
  ...shelved,
  greetings: [
    { title: "候潮", text: "潮".repeat(10) },
    ...shelved.greetings.slice(1),
    { title: "新篇", text: "新".repeat(3000) },
  ],
}
const views: Record<string, DraftView> = {
  traded: view("traded", traded, true),
  same: view("same", shelved, true),
  orphan: { ...view("orphan", cut, true, { stale: true }), changes: undefined },
  lost: view("lost", null, false),
  stage: view("stage", { ...shelved, greetings: [] }, false),
  cut: view("cut", cut, true),
  grown: view("grown", grown, true),
  whole: view("whole", shelved, false),
  clash: view("clash", cut, true, {
    stale: true,
    conflicts: [{ path: "/greetings", kind: "value" }],
    diagnostics: [{ rule: "missing-condition", level: "warn", path: "lore.town", message: "no condition in words" }],
  }),
}

runBrowserFixture(async ({ check }) => {
  let opened = 0
  globalThis.fetch = tracked(async (input, init) => {
    const path = (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).slice(4)
    const found = views[path.replace("/drafts/", "")]
    if (found) return Response.json(found)
    if (init?.method === "POST") opened++
    return new Response(null, { status: 404 })
  })
  const draft = (id: string, edit?: object): ChatLiveToolCall =>
    ({
      toolCallId: `call-${id}`,
      name: "cards_draft",
      input: { summary: id, ...(edit && { edit }) },
      status: "completed",
      draftId: id,
    }) as unknown as ChatLiveToolCall
  const turn = (id: number, ...calls: ChatLiveToolCall[]) =>
    ({ id, steps: [{ parts: calls.map((call) => ({ type: "tool-call", call })) }] }) as unknown as ChatLiveTurn
  // the first turn's draft was revised in the next, which took two more steps to its own
  const turns = [
    turn(1, draft("old", { card: "ferry" })),
    turn(2, draft("step", { draft: "old" }), draft("cut", { draft: "step" }), draft("whole")),
    turn(4, ...["traded", "same", "orphan"].map((id) => draft(id, { card: "ferry" })), draft("lost"), draft("stage")),
    turn(3, draft("grown", { card: "ferry" }), draft("clash", { card: "ferry" })),
  ]
  const index = chatIndex(turns)
  const dispose = render(
    () => (
      <ChatHistory value={() => index}>
        <div
          style={{ display: "flex", "flex-direction": "column", gap: "12px", "max-width": "40rem", padding: "16px" }}
        >
          <For each={turns}>{(one) => <ChatArtifacts turn={one} />}</For>
        </div>
        <Confirm />
      </ChatHistory>
    ),
    document.getElementById("root")!,
  )
  await quiet()
  const cardsShown = () => [...document.querySelectorAll<HTMLElement>(".chat-draft")]
  const cardOf = (id: string) => cardsShown().find((card) => card.querySelector("p")?.textContent === id)!
  const press = async (root: ParentNode, label: string) => {
    const key = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => (b.getAttribute("aria-label") ?? b.textContent.trim()) === label,
    )
    check(key, `a key says ${label}`)
    key?.click()
    await quiet()
  }
  check(
    cardsShown().length === 10 && cardsShown()[0].textContent.includes(t("chain.replaced")) && !cardOf("step"),
    `an earlier turn's draft says it has a successor, a step of this one is folded: ${cardsShown().length}`,
  )

  const preview = async (id: string) => {
    await press(cardOf(id), t("chain.preview"))
    check(await until(() => document.querySelector(".draft-overview")), `${id} is previewed`)
    return document.querySelector<HTMLElement>(".draft-preview")!
  }
  const shut = async () => {
    await press(document.querySelector(".drawer-head")!, t("common.close"))
    await until(() => !document.querySelector(".draft-preview"))
  }
  const lines = (root: ParentNode, selector: string) =>
    [...root.querySelectorAll<HTMLElement>(`.draft-overview ${selector}`)].map((e) => e.textContent)

  let body = await preview("cut")
  check(
    lines(body, ".part").join("|") === "开场3 → 2 篇 · 1 篇未变|人物与描写修改 1 · 移除 1",
    `the parts and their counts: ${lines(body, ".part").join("|")}`,
  )
  check(
    lines(body, "li").join("|") === "候潮2,015 → 565 字 (−72%)|归岸600 字|夜渡客320 字|老艄公900 → 880 字 (−2%)",
    `what goes and what shrinks: ${lines(body, "li").join("|")}`,
  )
  check(body.querySelector("del.name")?.textContent === "夜渡客", "what the draft takes out is struck through")
  check(body.querySelector(".draft-overview ~ .changes .change"), "the changes themselves follow")
  check(!body.querySelector(".draft-standing"), "a draft nothing stands against carries no notice")
  for (const stray of [...overreach(), ...strayCorners()]) check(false, `the preview: ${stray}`)
  chooseLocale("en")
  await quiet()
  check(
    lines(body, "li")[0] === "候潮2,015 → 565 characters (−72%)",
    `it follows the language: ${lines(body, "li")[0]}`,
  )
  chooseLocale("zh-CN")
  await quiet()
  await shut()

  body = await preview("whole")
  check(
    lines(body, ".part").join("|") === "开场3 篇|人物与描写2 项 · 1,220 字|设定2 项 · 常驻 1 · 条件 1 · 350 字" &&
      lines(body, "li").join("|") === "候潮2,015 字|夜航800 字|归岸600 字",
    `a new card is outlined: ${lines(body, ".part").join("|")} ${lines(body, "li").join("|")}`,
  )
  check(body.querySelector(".draft-overview ~ .code pre")?.textContent, "and its source follows")
  await shut()

  body = await preview("clash")
  const standing = body.querySelector(".draft-standing")
  check(
    standing?.textContent.includes(t("chat.conflictWrite")) &&
      standing.textContent.includes("/greetings" + t("draft.conflict.value")) &&
      standing.textContent.includes("lore.townno condition in words"),
    `what stands in its way is said first: ${standing?.textContent}`,
  )
  await shut()

  const fallbacks = [
    ["same", t("draft.unchanged"), false],
    ["orphan", t("draft.cardGone"), true],
    ["lost", t("draft.contentGone"), false],
  ] as const
  for (const [id, says, outlined] of fallbacks) {
    await press(cardOf(id), t("chain.preview"))
    await until(() => document.querySelector(".draft-preview p"))
    const shown = document.querySelector<HTMLElement>(".draft-preview")!
    check(
      shown.textContent.includes(says) && !!shown.querySelector(".draft-overview") === outlined,
      `${id} says how it stands: ${shown.textContent.slice(0, 80)}`,
    )
    check(!!shown.querySelector(".code") === outlined, `${id} shows a card only where there is one to show`)
    await shut()
  }
  body = await preview("stage")
  check(!lines(body, ".part").join().includes(t("draft.part.greetings")), "a card with no opening says nothing of them")
  await shut()

  const question = () => document.querySelector(".confirm p")?.textContent
  await press(cardOf("cut"), t("chat.openDraft"))
  const loss = "减少 1 篇开场，移除 1 个条目，缩短 2 处内容，正文净减 2,390 字"
  check(
    question() === t("chat.applyDraftLoss", { card: "渡口", loss }),
    `opening says what it takes away: ${question()}`,
  )
  chooseLocale("en")
  await quiet()
  check(
    question()?.startsWith("This draft leaves the card with 1 opening fewer, 1 entry removed, 2 parts shortened") &&
      document.querySelector("[data-agent-confirm]")?.getAttribute("data-agent-confirm") === question(),
    `the open question follows the language: ${question()}`,
  )
  chooseLocale("zh-CN")
  await quiet()
  await press(document.querySelector(".confirm")!, t("common.cancel"))
  await press(cardOf("traded"), t("chat.openDraft"))
  check(
    question() === t("chat.applyDraftLoss", { card: "渡口", loss: "缩短 1 处内容" }),
    `a card that grows still says what it cuts: ${question()}`,
  )
  await press(document.querySelector(".confirm")!, t("common.cancel"))
  await press(cardOf("grown"), t("chat.openDraft"))
  check(question() === t("chat.applyDraft", { card: "渡口" }), `an addition is asked plainly: ${question()}`)
  await press(document.querySelector(".confirm")!, t("common.cancel"))
  check(!opened, "asking opens nothing")
  dispose()
})
