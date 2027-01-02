// A free chat's title, asked of a model once: what it reads (the turns that landed, each side cut short), what it is
// told, and its answer made a title or refused. No hat, no tools, and no cache written: the work's cadence is
// `oneshot` (provider cache.ts). When it is asked and where the title goes is the host's (server library-chats.ts).
import { TITLE_TASK } from "./agents/builtin.ts"
export { TITLE_TASK }
import { openHandle, resolveAgents, type PreparedInvocation, type ResolvedAgent } from "./agents/index.ts"
import { layOut, textMessage } from "./prompt-layout.ts"
import { text, type Message, type Model } from "@effect-tavern/provider/src/call.ts"
import { Effect } from "effect"
import { chatTurnProse, chatTurnWrote, type ChatTurn } from "./chat.ts"
import { attachmentExcerpt, type PromptInput } from "./prompt-input.ts"

const SIDE_CHARS = 500
const TITLE_CHARS = 60
/** The latest turns read beside the first, when a long conversation is titled again. */
const LATEST = 2
const ATTEMPTS = 2

const cut = (s: string, n = SIDE_CHARS) => (s.length > n ? `${s.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : s)

/** What the player sent; what was attached or referred to first, so a long line never cuts it away. */
const asked = (input: PromptInput) =>
  cut(
    [
      ...(input.refs ?? []).map((r) => `[${r.kind}: ${cut(r.label, 80)}]`),
      ...(input.attachments ?? []).map((a) => `[file: ${cut(a.name, 80)}] ${cut(attachmentExcerpt(a), 120)}`),
      input.text.trim() || (input.note?.trim() ?? ""),
    ]
      .filter(Boolean)
      .join("\n"),
  )
const answered = (turn: ChatTurn) => {
  const tools = turn.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call.name] : [])))
  return cut([...(tools.length ? [`[tools: ${[...new Set(tools)].join(", ")}]`] : []), chatTurnProse(turn)].join("\n"))
}

const hasAnswer = (turn: ChatTurn): boolean =>
  turn.status !== "pending" && turn.status !== "failed" && chatTurnWrote(turn)

/** The turns a title can be made from: completed turns with a reply, or an in-flight turn that already has user input. */
export const titledTurns = (path: readonly ChatTurn[]): ChatTurn[] =>
  path.filter((t) => hasAnswer(t) || (t.status === "pending" && asked(t.input) !== ""))

const conversationOf = (turns: readonly ChatTurn[]) =>
  [
    "<conversation>",
    ...[...turns.slice(0, 1), ...turns.slice(1).slice(-LATEST)].map((t) =>
      hasAnswer(t)
        ? `<user>\n${asked(t.input)}\n</user>\n<assistant>\n${answered(t)}\n</assistant>`
        : `<user>\n${asked(t.input)}\n</user>`,
    ),
    "</conversation>",
  ].join("\n")

export const prepareTitle = (role: ResolvedAgent, model: Model) => openHandle(role).prepare("title", { model })

const titleMessages = (turns: readonly ChatTurn[], { layout }: Pick<PreparedInvocation, "layout">): Message[] =>
  layOut(layout, {
    base: (text = "") => [
      textMessage(
        { role: "system", content: text },
        "head",
        "lead",
        { kind: "harness", builtIn: true, path: "harness.title", label: "title" },
        "lead",
      ),
    ],
    conversation: () => [
      textMessage(
        { role: "user", content: conversationOf(turns) },
        "input",
        "input",
        { kind: "runtime", label: "conversation" },
        "input",
      ),
    ],
  }).messages

const PAIRS = ['""', "''", "“”", "‘’", "「」", "『』", "《》", "〈〉", "【】", "``", "**", "__"]
const LABEL = /^(?:标题|標題|タイトル|title)\s*[:：]\s*/i
const VAGUE = new Set(
  ["新对话", "新的对话", "新聊天", "未命名对话", "无标题", "对话", "聊天", "标题"].concat([
    "new chat",
    "new conversation",
    "untitled",
    "untitled chat",
    "chat",
    "conversation",
    "title",
  ]),
)
/** One pair of marks off the outside, when the two are each other's (《甲》与《乙》 keeps its own). */
const unwrapped = (s: string) => {
  const pair = PAIRS.find((p) => s.length > 2 && s.startsWith(p[0]) && s.endsWith(p[1]))
  const inner = s.slice(1, -1)
  return pair && (pair[0] === "*" || pair[0] === "_" || (!inner.includes(pair[0]) && !inner.includes(pair[1])))
    ? inner
    : s
}

/** A model's answer as a title; null when it holds none, or one that names nothing. */
export const cleanTitle = (raw: string): string | null => {
  let title = (raw.split(/[\r\n]+/).find((l) => l.trim()) ?? "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^#+\s+/, "")
  for (let was = ""; was !== title;) {
    was = title
    title = unwrapped(title.replace(LABEL, "").replace(/(?<!\.)[。.]$/, "")).trim()
  }
  title = Array.from(title).slice(0, TITLE_CHARS).join("").trim()
  return /[\p{L}\p{N}]/u.test(title) && !VAGUE.has(title.toLowerCase()) ? title : null
}

/** A title for the conversation `turns` are of, or null when no attempt gave one. */
export const askTitle = (
  model: Model,
  turns: readonly ChatTurn[],
  invocation: PreparedInvocation = prepareTitle(resolveAgents({})["builtin:sweep"], model),
): Effect.Effect<string | null> =>
  invocation
    .run(
      text(model, titleMessages(turns, invocation), {
        ...invocation.call,
        name: "title",
        maxRetries: 0,
        ...(invocation.effort !== undefined && { effort: invocation.effort }),
      }),
    )
    .pipe(
      Effect.map((reply) => cleanTitle(reply.text)),
      Effect.filterOrFail((title) => title !== null),
      Effect.retry({ times: ATTEMPTS - 1 }),
      Effect.orElseSucceed(() => null),
    )
