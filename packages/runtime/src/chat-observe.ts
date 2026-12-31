// Observing a free chat: once enough of it is unread, or the oldest unread turn has left the window, the oldest stretch of
// whole turns is read by a small model beside the conversation, and what may matter later is put on the stretch's last
// turn (chat.ts `ChatObservation`). What a request then makes of it: chat-observations.ts. When it is asked: the host's
// (server library-chat-observations.ts).
// Everything a stretch is read with stands on the branch up to its last turn, whatever was said since: a branch forked
// there later inherits the observation, and must learn nothing from the one it was made on.
import { object, type Message, type Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Schema } from "effect"
import { head } from "./agent-core/tool-output.ts"
import { openHandle, resolveAgents, type PreparedInvocation, type ResolvedAgent } from "./agents/index.ts"
import { OBSERVATION_BUDGET_TOKENS } from "./budget.ts"
import type { ChatToolCallFact, ChatTurn } from "./chat.ts"
import { resultOfFact } from "./chat-fold.ts"
import { observationsIn } from "./chat-observations.ts"
import { sent, turnTokens, userText, windowed } from "./chat-request.ts"
import type { NodeId } from "./ids.ts"
import * as Log from "./log.ts"
import { asked, layOut, textMessage } from "./prompt-layout.ts"
import { retiredWindowRange, selectRetiredSummaries } from "./retired-window.ts"
import { tokens } from "./tokens.ts"

/** Unread turns, in tokens as they go back to the model, that are observed without waiting for the window. */
const OBSERVE_AFTER_TOKENS = 16_000
/** What must be said after a failed try before the same turns are tried again. */
const RETRY_AFTER_TOKENS = 8_000
/** The most of the conversation one request reads. */
const MAX_SLICE_TOKENS = 32_000
/** The most of one turn a request reads: under the ceiling above in any script, so the first turn always fits. */
const MAX_TURN_CHARS = 24_000
const TOOL_INPUT_CHARS = 400
const TOOL_RESULT_CHARS = 800
/** What one stretch may leave: several of them fit in what a request gives them all (`OBSERVATION_BUDGET_TOKENS`). */
const MAX_OBSERVATION_TOKENS = 1_024

const ObservationOutput = Schema.Struct({ observation: Schema.String })

export interface ObservationSlice {
  /** The turns read, oldest first, none skipped. */
  readonly turns: readonly ChatTurn[]
  /** The last of them, where what was observed is kept. */
  readonly anchor: NodeId
  /** The branch up to the anchor: all the request may know. */
  readonly path: readonly ChatTurn[]
}
/** A try that failed: the first turn it read, and how much was unread then. */
export interface FailedObservation {
  readonly from: NodeId
  readonly tokens: number
}

/** `s` within about `n` characters: its opening and its end, where a long answer concludes and an error says why. */
const ends = (s: string, n: number): string => {
  if (s.length <= n) return s
  const tail = Math.floor(n / 3)
  return `${head(s, n - tail)}\n[…]\n${s.slice(s.length - tail).replace(/^[\uDC00-\uDFFF]/, "")}`
}

interface Piece {
  readonly tag: string
  readonly attrs?: string
  readonly text: string
}
const toolPiece = (call: ChatToolCallFact): Piece => {
  const result = resultOfFact(call)
  const said = result.ok ? result.value : result.message
  return {
    tag: "tool",
    attrs: ` name=${JSON.stringify(call.name)} status="${call.status}"`,
    text: [
      ends(JSON.stringify(call.input) ?? "", TOOL_INPUT_CHARS),
      ends(typeof said === "string" ? said : (JSON.stringify(said) ?? ""), TOOL_RESULT_CHARS),
    ].join("\n"),
  }
}
/** What was said and done in a turn, in order. Its reasoning is the model's own and is left out. */
const piecesOf = (t: ChatTurn): Piece[] =>
  [
    { tag: "user", text: userText(t.input) },
    ...t.steps.flatMap((step): Piece[] => [
      ...(step.inputs ?? []).map((u) => ({ tag: "user", text: userText(u.input) })),
      ...step.parts.flatMap((p): Piece[] => {
        if (p.type === "text") return [{ tag: "assistant", text: p.text.trim() }]
        return p.type === "tool-call" && sent(p.call) ? [toolPiece(p.call)] : []
      }),
    ]),
  ].filter((p) => p.text)

/** The one length every piece may have for all to fit in `room`: the short stand whole, the long share what is left. */
const fairShare = (lengths: readonly number[], room: number): number => {
  const sorted = [...lengths].sort((a, b) => a - b)
  let left = room
  for (const [i, n] of sorted.entries()) {
    const each = Math.floor(left / (sorted.length - i))
    if (n > each) return each
    left -= n
  }
  return room
}

const UNFINISHED: Partial<Record<ChatTurn["status"], string>> = {
  supplied: ' reply="written by the user"',
  stopped: ' reply="stopped by the user"',
  failed: ' reply="failed"',
  truncated: ' reply="cut off"',
}
const rendered = new WeakMap<ChatTurn, { readonly text: string; readonly tokens: number }>()
const turnText = (t: ChatTurn) => {
  let hit = rendered.get(t)
  if (!hit) {
    const pieces = piecesOf(t)
    const most = fairShare(
      pieces.map((p) => p.text.length),
      MAX_TURN_CHARS,
    )
    const body = pieces.map((p) => `<${p.tag}${p.attrs ?? ""}>\n${ends(p.text, most)}\n</${p.tag}>`)
    const text = `<turn${UNFINISHED[t.status] ?? ""}>\n${body.join("\n")}\n</turn>`
    rendered.set(t, (hit = { text, tokens: tokens(text) }))
  }
  return hit
}

const unsettled = (t: ChatTurn) => t.status === "pending" || t.status === "suspended"

/** The stretch due to be observed on the branch that ends at `at`, under the conversation's `ceiling`; none when too
 *  little is unread. Turns that have left the window are read apart from those still in it: what is written of a stretch
 *  is told only once all of it is out, so one lying across the cut would leave a gap. */
export const observationSlice = (
  log: Log.Log<ChatTurn>,
  at: NodeId,
  ceiling: number | null,
  failed?: FailedObservation,
): (ObservationSlice & { readonly unread: FailedObservation }) | undefined => {
  // Without a finite window ceiling no turn ever exits the window, so <observations> would never be consumed.
  if (ceiling === null || !Number.isFinite(ceiling)) return undefined
  if (!log.nodes.has(at)) return undefined
  const branch = Log.chain(log, at)
  const open = branch.findIndex(unsettled)
  const settled = open === -1 ? branch : branch.slice(0, open)
  const fresh = settled.slice(settled.findLastIndex((t) => t.observation) + 1)
  if (!fresh.length) return undefined
  const from = fresh[0].id
  const unread = fresh.reduce((n, t) => n + turnTokens(t), 0)
  const { ids: gone } = retiredWindowRange(settled, new Set(windowed(settled, ceiling).kept.map((t) => t.id)))
  const left = gone.has(from)
  if (!left && unread < OBSERVE_AFTER_TOKENS) return undefined
  if (failed?.from === from && unread < failed.tokens + RETRY_AFTER_TOKENS) return undefined
  const turns: ChatTurn[] = []
  let size = 0
  for (const t of fresh) {
    if (left && !gone.has(t.id)) break
    size += turnText(t).tokens
    if (turns.length && size > MAX_SLICE_TOKENS) break
    turns.push(t)
  }
  const anchor = turns.at(-1)!.id
  return {
    turns,
    anchor,
    path: settled.slice(0, settled.findIndex((t) => t.id === anchor) + 1),
    unread: { from, tokens: unread },
  }
}

export const prepareObservation = (role: ResolvedAgent, model: Model) => openHandle(role).prepare("observe", { model })

/** The request: what the branch had already kept by then, then the turns. */
const observationMessages = (
  { path, turns }: ObservationSlice,
  { layout }: Pick<PreparedInvocation, "layout">,
): Message[] => {
  const before = retiredWindowRange(path, new Set(turns.map((t) => t.id)))
  const recorded = selectRetiredSummaries(observationsIn(before.nodes), before, OBSERVATION_BUDGET_TOKENS).items
  return layOut(layout, {
    base: (text = "") => [
      textMessage(
        { role: "system", content: text },
        "head",
        "lead",
        { kind: "harness", builtIn: true, path: "harness.observe", label: "observe" },
        "lead",
      ),
    ],
    conversation: () =>
      asked(
        "conversation",
        recorded.length ? `<recorded>\n${recorded.map((o) => o.text).join("\n\n")}\n</recorded>` : undefined,
        `<conversation>\n${turns.map((t) => turnText(t).text).join("\n")}\n</conversation>`,
      ),
  }).messages
}

/** An answer as it is kept: its opening lines, should it run on past what one stretch may leave. */
const keptText = (raw: string): string => {
  let text = raw.trim()
  while (tokens(text) > MAX_OBSERVATION_TOKENS) {
    const line = text.lastIndexOf("\n")
    text = (line > 0 ? text.slice(0, line) : head(text, Math.floor(text.length / 2))).trimEnd()
  }
  return text
}

/** What `model` observes in `slice`; empty when it finds nothing worth keeping. Asked once: the host tries again later. */
export const askObservation = (
  model: Model,
  slice: ObservationSlice,
  invocation: PreparedInvocation = prepareObservation(resolveAgents({})["builtin:sweep"], model),
) =>
  invocation
    .run(
      object(model, ObservationOutput, observationMessages(slice, invocation), {
        ...invocation.call,
        name: "observe",
        maxRetries: 0,
        ...(invocation.effort && { effort: invocation.effort }),
      }),
    )
    .pipe(Effect.map(({ value }) => keptText(value.observation)))
