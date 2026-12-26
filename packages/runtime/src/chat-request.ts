import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
// Playground can wear a hat and the standing entries of a writing pack. Agent instead carries the host's
// instructions, built-in tools and the player's Agent prompt. Both apply the same optional window as a story,
// and signed reasoning travels with an unchanged prefix.
import { zoned } from "@effect-tavern/provider/src/cache.ts"
import type { CallOptions, Message, Model } from "@effect-tavern/provider/src/call.ts"
import { toolResultOutput } from "@effect-tavern/provider/src/tool-result.ts"
import { transformForTargetModel, withModelOrigin } from "@effect-tavern/provider/src/transform.ts"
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
import { DELIVER } from "./hat-messages.ts"
import { resolveWithTrace, type Layer } from "./layer.ts"
import { expand } from "./names.ts"
import { resolveDeterministicWindow, type TranscriptEntry } from "./projection.ts"
import { writingBlocks } from "./request.ts"
import { canonicalJson, hashUtf8, type ObjectId } from "./storage.ts"
import type { ReadBodies } from "./attachment-cas.ts"
import { DocumentBuilder, traceForMessage, type DocumentMessage } from "./document-builder.ts"
import { hatDocuments, sourceMessage } from "./chat-document.ts"
import { projectHatForAgent } from "./hat-projection.ts"
import type { OmittedItem, SourceRef } from "./trace.ts"
import {
  attachmentBytes,
  attachmentExcerpt,
  attachmentHashes,
  attachmentTag,
  filled,
  formatAttachments,
  formatReferences,
  MAX_AGENT_LINE_ATTACHMENT_BYTES,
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
  /** The bodies of past attachments; the line's own come whole in `input` (attachment-cas.ts). */
  readonly readBodies?: ReadBodies
}
export interface ChatRequest {
  readonly thinkingPrefix?: ObjectId
  readonly messages: Message[]
  /** Where the past was cut, a story's window in the same shape (its budget the conversation's own ceiling). */
  readonly window: WindowView
  readonly traces: import("./trace.ts").MessageTrace[]
  readonly omitted: OmittedItem[]
}

/** Keep migrated notes beside the text, then all reference material in the user message. */
const userText = (input: ChatInput, tag?: (a: TextAttachment) => string): string =>
  [input.text, input.note, formatAttachments(input.attachments, tag), formatReferences(input.refs)]
    .filter((s): s is string => !!s?.trim())
    .join("\n\n")

const readerOf = (mode: ChatRunSnapshot["mode"]) => (mode === "agent" ? READ_OUTPUT : undefined)
/** An attachment that does not go whole: its opening, the hash its body is kept under (a text's own, never the one it
 *  came with: `storedInput`) and, for an Agent, the tool that reads the rest. */
const omittedTag = (a: TextAttachment, reader?: string): string => {
  const [opening, bytes] = [attachmentExcerpt(a), attachmentBytes(a)]
  const hash = a.text === undefined ? a.hash : hashUtf8(a.text)
  const by = hash ? ` hash="${hash}" omitted="true"${reader ? ` read_with="${reader}"` : ""}` : ` omitted="true"`
  return attachmentTag(a, bytes > utf8Bytes(opening) ? `${opening}…` : opening, ` bytes="${bytes}"${by}`)
}

/** `list` in order, each while it fits in what the ones before it left of `budget`. */
const within = (list: readonly TextAttachment[], budget: number): TextAttachment[] => {
  let left = budget
  return list.filter((a) => {
    const fits = attachmentBytes(a) <= left
    if (fits) left -= attachmentBytes(a)
    return fits
  })
}
/** The attachments a line sends whole: all of them, or an Agent's while `MAX_AGENT_LINE_ATTACHMENT_BYTES` lasts, the rest
 *  being its own to read by hash. A past line is cut as it was when it was sent, so its bytes go back the same. */
const wholeOf = ({ attachments = [] }: ChatInput, mode: ChatRunSnapshot["mode"]) =>
  mode === "agent" ? within(attachments, MAX_AGENT_LINE_ATTACHMENT_BYTES) : attachments

/** How the past's attachments go back: those its lines sent whole while `MAX_HISTORY_ATTACHMENT_BYTES` lasts, the newest
 *  first. Only the bodies that go back are read. */
const pastAttachments = (kept: readonly ChatTurn[], mode: ChatRunSnapshot["mode"], read?: ReadBodies) => {
  const sent = kept.flatMap((t) => wholeOf(t.input, mode)).reverse()
  const whole = new Set(within(sent, MAX_HISTORY_ATTACHMENT_BYTES))
  const wanted = attachmentHashes({ attachments: [...whole].filter((a) => a.text === undefined) })
  const bodies = wanted.length ? read?.(wanted) : undefined
  return (a: TextAttachment): string => {
    const text = whole.has(a) ? (a.text ?? (a.hash && bodies?.get(a.hash))) : undefined
    return text === undefined ? omittedTag(a, readerOf(mode)) : attachmentTag(a, text)
  }
}
const lineAttachments = (input: ChatInput, mode: ChatRunSnapshot["mode"]) => {
  const whole = new Set(wholeOf(input, mode))
  return (a: TextAttachment): string => (whole.has(a) ? attachmentTag(a) : omittedTag(a, readerOf(mode)))
}

/** One past turn as it goes back: the line, then each step as the assistant's message (reasoning, text and tool calls in
 *  the order written) followed by a tool message per result, as the tool loop sent them (provider tool-loop.ts): the
 *  same bytes, so the turn's cached prefix holds. A call whose arguments never closed was never sent and goes back as
 *  nothing. A turn that wrote nothing is its line alone. */
type AssistantPart = Exclude<Extract<Message, { role: "assistant" }>["content"], string>[number]
type ToolResultPart = Exclude<Extract<Message, { role: "tool" }>["content"], string>[number]

const sent = (call: ChatToolCallFact) => !(call.status === "aborted" && call.input === null)

const turnMessages = (t: ChatTurn, reasoningBack: boolean, tag: (a: TextAttachment) => string): Message[] => {
  const line = userText(t.input, tag)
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
  // an attachment that may go back whole weighs by its size (no body is read to count), a larger one by its opening
  const whole = new Set(wholeOf(t.input, t.run?.mode))
  const weigh = (a: TextAttachment) => {
    const bytes = attachmentBytes(a)
    return whole.has(a) && bytes <= MAX_HISTORY_ATTACHMENT_BYTES ? Math.ceil(bytes / 4) : tokens(omittedTag(a))
  }
  hit =
    tokens(userText({ ...t.input, attachments: [] })) +
    (t.input.attachments ?? []).reduce((n, a) => n + weigh(a), 0) +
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
  const sourceHat = spec.hat
  const projection =
    spec.run.mode === "agent" ? projectHatForAgent(sourceHat) : { hat: sourceHat, omitted: [] as OmittedItem[] }
  const hat = projection.hat
  const tool = hatToolName(hat)
  const writing = spec.pack
    ? writingBlocks({ ...staged(resolveWithTrace(undefined, { pack: spec.pack }).resolved, {}), input: spec.input })
    : undefined
  const standing = writing?.head?.text()
  const tail = writing?.tail?.text()
  const headItems: DocumentMessage[] = [
    ...hatDocuments(hat?.narrate?.lead, "lead", hat, "head"),
    ...(tool
      ? [
          sourceMessage(
            { role: "system", content: expand(DELIVER, { tool }) },
            "head",
            "lead",
            { kind: "harness", builtIn: true, path: "chat.deliver" },
            "lead",
          ),
        ]
      : []),
    ...(standing
      ? [
          sourceMessage(
            { role: "system", content: standing },
            "head",
            "standing_context",
            { kind: "pack", packId: spec.pack?.id, packName: spec.pack?.name, label: "standing context" },
            "context",
          ),
        ]
      : []),
    ...(spec.systemPrompt?.trim()
      ? [
          sourceMessage(
            { role: "system", content: spec.systemPrompt },
            "head",
            "lead",
            { kind: "runtime", label: "agentInstructions", rawText: spec.systemPrompt },
            "lead",
          ),
        ]
      : []),
    ...hatDocuments(hat?.narrate?.head, "head", hat, "head"),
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
          hat: sourceHat,
          standing,
          tail,
          activeTools,
          systemPrompt: spec.systemPrompt,
          cutAfter: window.cut.cutAfter,
        }),
      )
    : undefined
  const boundary = thinkingBoundary(kept, thinkingPrefix)
  const tag = pastAttachments(kept, spec.run.mode, spec.readBodies)
  const pastItems = kept.flatMap((t, i) =>
    turnMessages(t, i >= boundary, tag).map((rawMessage) => {
      const origin = t.run?.format ? { format: t.run.format, model: String(t.run.model) } : undefined
      const message = withModelOrigin(rawMessage, origin)
      const source: SourceRef = {
        kind: "story",
        nodeId: t.id,
        label: message.role === "user" ? "turn.input" : "turn.reply",
      }
      const subzone = message.role === "user" ? "input" : message.role === "tool" ? "context" : "history"
      return sourceMessage(message, "history", subzone, source, "history")
    }),
  )
  const line = userText(spec.input, lineAttachments(spec.input, spec.run.mode))
  const mark = (items: DocumentMessage[], zone: "static" | "prefix") =>
    items.map((item, i) => (i === items.length - 1 ? { ...item, message: zoned(item.message, zone) } : item))
  const turnItems = hatDocuments(hat?.narrate?.turn, "turn", hat, "input")
  const lineMessage = line
    ? sourceMessage(
        { role: "user", content: line },
        "input",
        "input",
        { kind: "runtime", label: "input", rawText: line },
        "input",
      )
    : undefined
  const tailItems = [
    ...(tail
      ? [
          sourceMessage(
            { role: "system", content: tail },
            "tail",
            "tail",
            { kind: "pack", packId: spec.pack?.id, packName: spec.pack?.name, label: "writing tail" },
            "tail",
          ),
        ]
      : []),
    ...hatDocuments(hat?.narrate?.tail, "tail", hat, "tail"),
  ]
  const omitted = [...projection.omitted]
  const outside = spec.path.slice(0, spec.path.length - kept.length)
  if (outside.length) {
    const first = outside[0]
    const last = outside.at(-1)!
    const label = first === last ? `#${first.id}` : `#${first.id}–#${last.id}`
    omitted.push({
      category: "turn",
      id: `turns-${first.id}-${last.id}`,
      label,
      reason: "outside_window",
      detail: `${outside.length} turns before the conversation window`,
      source: { kind: "story", nodeId: first.id, label },
    })
  }
  for (const attachment of spec.input.attachments ?? []) {
    if (!wholeOf(spec.input, spec.run.mode).includes(attachment))
      omitted.push({
        category: "entry",
        id: `attachment-${attachment.hash ?? hashUtf8(attachment.text ?? attachment.name)}`,
        label: attachment.name,
        reason: "attachment_spilled",
        detail: "Only the opening and content hash are inline. Use read_output for the remainder when available.",
        source: { kind: "runtime", label: "input.attachment", rawText: attachment.name },
        preview: attachmentExcerpt(attachment),
      })
  }
  const all = [
    ...mark(headItems, "static"),
    ...mark(pastItems, "prefix"),
    ...turnItems,
    ...(lineMessage ? [lineMessage] : []),
    ...tailItems,
  ]
  const document = new DocumentBuilder()
  all.forEach((item) => document.add(item))
  const identity = { format: spec.format, model: String(spec.run.model) }
  const projected = transformForTargetModel(document.messages, identity, identity)
  let traceIndex = 0
  const traces = document.traces.flatMap((trace, sourceIndex) => {
    const retained = transformForTargetModel([document.messages[sourceIndex]], identity, identity).length > 0
    if (!retained) return []
    const message = projected[traceIndex]
    return [traceForMessage(trace, message, traceIndex++)]
  })
  return {
    ...(thinkingPrefix && { thinkingPrefix }),
    messages: projected,
    traces,
    omitted,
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
  model: Pick<Model, "effort" | "maxOutputTokens" | "format">,
  hat: Hat | undefined,
  tools: readonly string[],
  blobs: Map<ObjectId, string>,
  toolSurfaceFingerprint?: ObjectId,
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
    format: model.format,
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
    ...(toolSurfaceFingerprint && { toolSurfaceFingerprint }),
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
    ...hatCallOptions(s.mode === "agent" ? projectHatForAgent(hat).hat : hat),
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
  ) => { readonly pair: ChatModelPair; readonly model: Model; readonly sessionId?: string }
}
