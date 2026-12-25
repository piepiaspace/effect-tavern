import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
// Playground can wear a hat and the standing entries of a writing pack. Agent instead carries the host's
// instructions, built-in tools and the player's Agent prompt. Both apply the same optional window as a story,
// and signed reasoning travels with an unchanged prefix.
import { zoned } from "@effect-tavern/provider/src/cache.ts"
import type { CallOptions, Message, Model } from "@effect-tavern/provider/src/call.ts"
import { toolResultOutput } from "@effect-tavern/provider/src/tool-result.ts"
import { WINDOW_STRIDE_TOKENS, type WindowView } from "./budget.ts"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import {
  EXCERPT_HEAD_CHARS,
  type ChatInput,
  type ChatModelPair,
  type ChatRunSnapshot,
  type ChatSettings,
  type ChatToolCallFact,
  type ChatTurn,
} from "./chat.ts"
import { head, READ_OUTPUT, resultOfFact, wellFormed } from "./chat-fold.ts"
import { hatToolName, staged, type Hat } from "./fragment.ts"
import { DELIVER, hatSlotMessages } from "./hat-messages.ts"
import { resolveWithTrace, type Layer } from "./layer.ts"
import { expand } from "./names.ts"
import { resolveDeterministicWindow, type TranscriptEntry } from "./projection.ts"
import { writingBlocks } from "./request.ts"
import { canonicalJson, hashUtf8, type ObjectId } from "./storage.ts"
import {
  attachmentBytes,
  attachmentExcerpt,
  attribute,
  filled,
  formatReferences,
  MAX_HISTORY_ATTACHMENT_BYTES,
  utf8Bytes,
  type TextAttachment,
} from "./prompt-input.ts"
import { tokens } from "./tokens.ts"

/** What a chat request is assembled from. */
export interface ChatRequestSpec {
  /** The turns before this one, root first. */
  readonly path: readonly ChatTurn[]
  readonly input: ChatInput
  readonly run: ChatRunSnapshot
  readonly systemPrompt?: string | undefined
  readonly hat?: Hat | undefined
  readonly pack?: Layer | undefined
  readonly format: Model["format"]
  /** The connection's say: past reasoning parts go back (provider capabilities `reasoningBack`). */
  readonly reasoningBack?: boolean | undefined
  /** The conversation's own ceiling on the past, in tokens; null: the whole path goes. */
  readonly ceiling: number | null
  /** Resolves an externalized attachment hash from the conversation's CAS store. */
  readonly readAttachment?: (hash: ObjectId) => string | undefined
}
export interface ChatRequest {
  readonly thinkingPrefix?: ObjectId
  readonly messages: Message[]
  /** Where the past was cut, a story's window in the same shape (its budget the conversation's own ceiling). */
  readonly window: WindowView
}

interface FormatAttachmentsOptions {
  readonly resolve?: (hash: ObjectId) => string | undefined
  readonly omit?: (attachment: TextAttachment, index: number) => boolean
  readonly toolName?: string
}

const omittedAttachmentTag = (a: TextAttachment, toolName?: string): string => {
  const bytes = attachmentBytes(a)
  const excerpt = attachmentExcerpt(a)
  const suffix = bytes > utf8Bytes(excerpt) ? "…" : ""
  const hashAttr = a.hash ? ` hash="${a.hash}"` : ""
  const readAttr = a.hash && toolName ? ` read_with="${attribute(toolName)}"` : ""
  return `<attachment name="${attribute(a.name)}" media_type="${a.mediaType}" bytes="${bytes}"${hashAttr} omitted="true"${readAttr}>\n${excerpt}${suffix}\n</attachment>`
}

const formatChatAttachments = (attachments?: readonly TextAttachment[], options?: FormatAttachmentsOptions) =>
  attachments?.length
    ? [
        "<reference_attachments>",
        ...attachments.map((a, index) => {
          if (options?.omit?.(a, index)) return omittedAttachmentTag(a, options.toolName)
          const body = a.text ?? (a.hash ? options?.resolve?.(a.hash) : undefined)
          if (body === undefined) return omittedAttachmentTag(a, options?.toolName)
          return `<attachment name="${attribute(a.name)}" media_type="${a.mediaType}">\n${body}\n</attachment>`
        }),
        "</reference_attachments>",
      ].join("\n")
    : ""

/** Keep migrated notes beside the text, then all reference material in the user message. */
const userText = (input: ChatInput, attachments?: FormatAttachmentsOptions): string =>
  [input.text, input.note, formatChatAttachments(input.attachments, attachments), formatReferences(input.refs)]
    .filter((s): s is string => !!s?.trim())
    .join("\n\n")

/** Decide which past attachments stay inline within the 64 KiB history budget (newest turns first). */
const planHistoryAttachments = (
  kept: readonly ChatTurn[],
  readAttachment?: (hash: ObjectId) => string | undefined,
): Map<number, Set<number>> => {
  const omitted = new Map<number, Set<number>>()
  let remaining = MAX_HISTORY_ATTACHMENT_BYTES
  for (let i = kept.length - 1; i >= 0; i--) {
    const list = kept[i].input.attachments
    if (!list?.length) continue
    for (let j = list.length - 1; j >= 0; j--) {
      const a = list[j]
      const bytes = attachmentBytes(a)
      const hasBody = a.text !== undefined || (a.hash !== undefined && readAttachment?.(a.hash) !== undefined)
      if (hasBody && bytes <= remaining) {
        remaining -= bytes
      } else {
        let set = omitted.get(i)
        if (!set) {
          set = new Set<number>()
          omitted.set(i, set)
        }
        set.add(j)
      }
    }
  }
  return omitted
}

/** One past turn as it goes back: the line, then each step as the assistant's message (reasoning, text and tool calls in
 *  the order written) followed by a tool message per result, as the tool loop sent them (provider tool-loop.ts): the
 *  same bytes, so the turn's cached prefix holds. A call whose arguments never closed was never sent and goes back as
 *  nothing. A turn that wrote nothing is its line alone. */
type AssistantPart = Exclude<Extract<Message, { role: "assistant" }>["content"], string>[number]
type ToolResultPart = Exclude<Extract<Message, { role: "tool" }>["content"], string>[number]

const sent = (call: ChatToolCallFact) => !(call.status === "aborted" && call.input === null)

const turnMessages = (t: ChatTurn, reasoningBack: boolean, attachments?: FormatAttachmentsOptions): Message[] => {
  const line = userText(t.input, attachments)
  const out: Message[] = line ? [{ role: "user", content: line }] : []
  for (const step of t.steps) {
    const content = step.parts.flatMap((p): AssistantPart[] => {
      if (p.type === "text") return p.text ? [{ type: "text", text: p.text }] : []
      if (p.type === "reasoning")
        return reasoningBack
          ? [
              {
                type: "reasoning",
                text: p.text,
                ...(p.providerOptions && { providerOptions: p.providerOptions }),
              },
            ]
          : []
      return sent(p.call)
        ? [{ type: "tool-call", toolCallId: p.call.toolCallId, toolName: p.call.name, input: p.call.input }]
        : []
    })
    if (content.length) out.push({ role: "assistant", content })
    for (const p of step.parts)
      if (p.type === "tool-call" && sent(p.call))
        out.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: p.call.toolCallId,
              toolName: p.call.name,
              output: toolResultOutput(resultOfFact(p.call)),
            } satisfies ToolResultPart,
          ],
        })
  }
  return out
}

const turnTokensCache = new WeakMap<ChatTurn, number>()

/** What a turn costs as it goes back, by the estimate every window reads (tokens.ts): its line, its text, its tool
 *  calls and results; reasoning is the connection's to send or not and is not counted. */
export const turnTokens = (t: ChatTurn): number => {
  let hit = turnTokensCache.get(t)
  if (hit !== undefined) return hit
  const attachmentCost = (t.input.attachments ?? []).reduce((sum, a) => {
    const bytes = attachmentBytes(a)
    return (
      sum +
      (bytes <= MAX_HISTORY_ATTACHMENT_BYTES
        ? a.text !== undefined
          ? tokens(a.text)
          : Math.ceil(bytes / 4)
        : tokens(attachmentExcerpt(a)) + 24)
    )
  }, 0)
  hit =
    tokens(
      [t.input.text, t.input.note, formatReferences(t.input.refs)].filter((s): s is string => !!s?.trim()).join("\n\n"),
    ) +
    attachmentCost +
    t.steps
      .flatMap((s) => s.parts)
      .reduce((n, p) => {
        if (p.type === "text") return n + tokens(p.text)
        if (p.type === "reasoning") return n
        return n + tokens(JSON.stringify(p.call.input) ?? "") + tokens(toolResultOutput(resultOfFact(p.call)).value)
      }, 0)
  turnTokensCache.set(t, hit)
  return hit
}

/** The path under the conversation's ceiling: whole turns from a cut on, by the window law of a story's transcript. */
const windowed = (path: readonly ChatTurn[], ceiling: number | null) => {
  const entries: TranscriptEntry[] = path.map((t) => ({
    kind: "exchange",
    nodeId: t.id,
    // The cut needs only presence. Avoid formatting every attachment again after counting tokens.
    ...(filled(t.input) && { user: t.input.text }),
    lines: [],
    assistant: [],
    tokens: turnTokens(t),
  }))
  const cut = resolveDeterministicWindow(entries, { ceiling, stride: WINDOW_STRIDE_TOKENS })
  const kept = path.slice(path.length - cut.entries.length)
  const window: WindowView = {
    budget: { ceiling, from: "conversation", stride: WINDOW_STRIDE_TOKENS },
    cut: {
      tokens: cut.tokens,
      outside: path.length - kept.length,
      ...(cut.cutAfter !== undefined && { cutAfter: cut.cutAfter }),
    },
  }
  return { kept, window }
}

/** The log is immutable along a branch. For reasoning to travel with a message, every turn from there
 * to here must share the same static prefix and the same first visible ancestor. Once either changes,
 * a later switch back cannot restore a block that intervening messages were generated without. */
const thinkingBoundary = (kept: readonly ChatTurn[], prefix: ObjectId | undefined) => {
  let start = kept.length
  while (prefix && start && kept[start - 1].run?.thinkingPrefix === prefix) start--
  return start
}

/** The request: the hat's lead, its delivery line, the player's system message, the hat's head (the head ends there,
 *  cached as `static`); the past (cached as `prefix` to its last message); the hat's turn, the new line, the hat's tail. */
export const chatRequest = (spec: ChatRequestSpec): ChatRequest => {
  const { hat } = spec
  const tool = hatToolName(hat)
  const writing = spec.pack
    ? writingBlocks({ ...staged(resolveWithTrace(undefined, { pack: spec.pack }).resolved, {}), input: spec.input })
    : undefined
  const standing = writing?.head?.text()
  const tail = writing?.tail?.text()
  const head: Message[] = [
    ...hatSlotMessages(hat?.narrate?.lead, "lead"),
    ...(tool ? [{ role: "system" as const, content: expand(DELIVER, { tool }) }] : []),
    ...(standing ? [{ role: "system" as const, content: standing }] : []),
    ...(spec.systemPrompt?.trim() ? [{ role: "system" as const, content: spec.systemPrompt }] : []),
    ...hatSlotMessages(hat?.narrate?.head, "head"),
  ]
  const { kept, window } = windowed(spec.path, spec.ceiling)
  const { provider, model, activeTools } = spec.run
  const thinkingPrefix = spec.reasoningBack
    ? hashUtf8(
        canonicalJson({
          provider,
          model,
          format: spec.format,
          mode: spec.run.mode,
          hat,
          standing,
          tail,
          activeTools,
          systemPrompt: spec.systemPrompt,
          cutAfter: window.cut.cutAfter,
        }),
      )
    : undefined
  const boundary = thinkingBoundary(kept, thinkingPrefix)
  const toolName = spec.run.mode === "agent" ? READ_OUTPUT : undefined
  const omittedHistory = planHistoryAttachments(kept, spec.readAttachment)
  const past = kept.flatMap((t, i) => {
    const omittedSet = omittedHistory.get(i)
    return turnMessages(t, i >= boundary, {
      resolve: spec.readAttachment,
      omit: omittedSet ? (_a, idx) => omittedSet.has(idx) : undefined,
      toolName,
    })
  })
  const line = userText(spec.input, { resolve: spec.readAttachment, toolName })
  const mark = (ms: Message[], zone: "static" | "prefix") =>
    ms.map((m, i) => (i === ms.length - 1 ? zoned(m, zone) : m))
  return {
    ...(thinkingPrefix && { thinkingPrefix }),
    messages: [
      ...mark(head, "static"),
      ...mark(past, "prefix"),
      ...hatSlotMessages(hat?.narrate?.turn, "turn"),
      ...(line ? [{ role: "user" as const, content: line }] : []),
      ...(tail ? [{ role: "system" as const, content: tail }] : []),
      ...hatSlotMessages(hat?.narrate?.tail, "tail"),
    ],
    window,
  }
}

const CONTEXT_HOLE = /\{\{\s*context\s*\}\}/
/** The call options a worn hat asks for: its delivery tool, each field the hat's own when written (`{{tool}}` filled; a
 *  description waiting on `{{context}}`, which only a story's wrap fills, keeps the default), else the provider's. */
const hatCallOptions = (hat: Hat | undefined): Pick<CallOptions, "deliver" | "toolChoice" | "deliverTool"> => {
  const name = hatToolName(hat)
  if (!hat || !name) return {}
  const own = (field: "description" | "param") => {
    const text = hat.tool?.[field]
    return text?.trim() && !(field === "description" && CONTEXT_HOLE.test(text))
      ? expand(text, { tool: name })
      : undefined
  }
  const description = own("description")
  const param = own("param")
  return {
    deliver: "tool",
    ...(hat.toolChoice && { toolChoice: hat.toolChoice }),
    deliverTool: { name, ...(description && { description }), ...(param && { param }) },
  }
}

/** Up to this many UTF-8 bytes a system prompt rides its snapshot whole; past it, by hash, with its head. */
const SYSTEM_PROMPT_INLINE_BYTES = 4 * 1024
/** An output cap a snapshot can hold: a whole count of at least one. */
const capOf = (n: number | undefined) => (n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined)

/** What a run ran with, resolved and frozen onto its node: the pair asked, the hat worn, the system prompt (whole when
 *  short, else its head and the hash it is kept under, put in `blobs`), the effort and the sampling in force (each the
 *  conversation's, else the connection's; a knob nobody set absent), the ceiling, the tools. */
export const runSnapshot = (
  s: ChatSettings,
  pair: ChatModelPair,
  model: Pick<Model, "effort" | "maxOutputTokens">,
  hat: Hat | undefined,
  tools: readonly string[],
  blobs: Map<ObjectId, string>,
): ChatRunSnapshot => {
  const userPrompt = s.mode === "agent" ? s.agentPrompt : s.systemPrompt
  const prompt = userPrompt?.trim() ? userPrompt : undefined
  const long = prompt !== undefined && utf8ToBytes(prompt).length > SYSTEM_PROMPT_INLINE_BYTES
  const hash = long ? hashUtf8(wellFormed(prompt)) : undefined
  if (hash) blobs.set(hash, wellFormed(prompt!))
  const effort = s.effort ?? model.effort
  const cap = capOf(s.sampling?.maxOutputTokens ?? model.maxOutputTokens)
  const sampling = { ...s.sampling, ...(cap !== undefined && { maxOutputTokens: cap }) }
  return {
    provider: pair.provider,
    model: pair.model,
    mode: s.mode ?? "playground",
    ...(s.mode === "agent" && { autoApply: !!s.autoApply }),
    ...(s.externalMcp && { externalMcp: s.externalMcp }),
    ...(s.pack && { pack: s.pack }),
    ...(hat && { hat: hat.id }),
    hasSystemPrompt: prompt !== undefined,
    ...(prompt !== undefined && { systemPromptPreview: long ? head(prompt, EXCERPT_HEAD_CHARS) : prompt }),
    ...(hash && { systemPromptHash: hash }),
    ...(effort && { effort }),
    ...(Object.keys(sampling).length && { sampling }),
    windowCeiling: s.window?.ceiling ?? null,
    ...(tools.length && { activeTools: [...tools] }),
  }
}

/** The call options a conversation's settings name over its connection's own: its effort and output cap when set, the
 *  sampling knobs it set (no other), and its hat's delivery. */
export const chatCallOptions = (s: ChatSettings, hat: Hat | undefined): CallOptions => {
  const { temperature, topP, maxOutputTokens, stopSequences } = s.sampling ?? {}
  const knobs = {
    ...(temperature !== undefined && { temperature }),
    ...(topP !== undefined && { topP }),
    ...(stopSequences?.length && { stopSequences: [...stopSequences] }),
  }
  return {
    name: "chat",
    ...(s.effort && { effort: s.effort }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(Object.keys(knobs).length && { sampling: knobs }),
    ...hatCallOptions(hat),
  }
}

/** What a conversation that names nothing inherits from a connection: its effort and output cap. */
export const inheritedOf = (model: Pick<Model, "effort" | "maxOutputTokens">) => {
  const cap = capOf(model.maxOutputTokens)
  return { ...(model.effort && { effort: model.effort }), ...(cap !== undefined && { maxOutputTokens: cap }) }
}

/** The models a chat runs on: the conversation's pair, or the main model when it names none (with the pair that is,
 *  for the snapshot). Throws `NoModel` or `ConnectionError`. A connection's routing hat is never the chat's. */
export interface ChatModels {
  readonly resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
  ) => { readonly pair: ChatModelPair; readonly model: Model }
}
