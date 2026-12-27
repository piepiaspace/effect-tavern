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
  const sent = kept
    .flatMap((t) => [t.input, ...t.steps.flatMap((s) => (s.inputs ?? []).map((u) => u.input))])
    .flatMap((entry) => wholeOf(entry, mode))
    .reverse()
  const whole = new Set(within(sent, MAX_HISTORY_ATTACHMENT_BYTES))
  const wanted = attachmentHashes({ attachments: [...whole].filter((a) => a.text === undefined) })
  const bodies = wanted.length ? read?.(wanted) : undefined
  const textOf = (a: TextAttachment) => (whole.has(a) ? (a.text ?? (a.hash && bodies?.get(a.hash))) : undefined)
  return {
    tag: (a: TextAttachment): string => {
      const text = textOf(a)
      return text === undefined ? omittedTag(a, readerOf(mode)) : attachmentTag(a, text)
    },
    /** Those a line sent whole that no longer go so: from the oldest of them on, the past reads otherwise. */
    shortened: sent.filter((a) => textOf(a) === undefined).map((a) => a.hash ?? hashUtf8(a.text ?? "")),
  }
}
const lineAttachments = (input: ChatInput, mode: ChatRunSnapshot["mode"]) => {
  const whole = new Set(wholeOf(input, mode))
  return (a: TextAttachment): string => (whole.has(a) ? attachmentTag(a) : omittedTag(a, readerOf(mode)))
}

/** Format a live chat input (opening or runtime steer/followUp) with the exact attachment policy used by `chatRequest`. */
export const formatChatInput = (input: ChatInput, mode: ChatRunSnapshot["mode"]): string =>
  userText(input, lineAttachments(input, mode))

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
    for (const admitted of step.inputs ?? []) {
      const text = userText(admitted.input, tag)
      if (text) out.push({ role: "user", content: text })
    }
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
  const inputTokens = (entry: ChatInput) => {
    const whole = new Set(wholeOf(entry, t.run?.mode))
    const weigh = (a: TextAttachment) => {
      const bytes = attachmentBytes(a)
      return whole.has(a) && bytes <= MAX_HISTORY_ATTACHMENT_BYTES ? Math.ceil(bytes / 4) : tokens(omittedTag(a))
    }
    return tokens(userText({ ...entry, attachments: [] })) + (entry.attachments ?? []).reduce((n, a) => n + weigh(a), 0)
  }
  hit =
    inputTokens(t.input) +
    t.steps.reduce(
      (n, s) =>
        n +
        (s.inputs ?? []).reduce((sum, u) => sum + inputTokens(u.input), 0) +
        s.parts.reduce((sum, p) => {
          if (p.type === "text") return sum + tokens(p.text)
          if (p.type === "reasoning") return sum
          return sum + tokens(JSON.stringify(p.call.input) ?? "") + tokens(toolResultOutput(resultOfFact(p.call)).value)
        }, 0),
      0,
    )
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

/** The request: the hat's lead, its delivery line, the player's system message, the hat's head (the head ends there,
 *  cached as `static`); the past (cached as `prefix` to its last message); the hat's turn, the new line, the hat's tail. */
export const chatRequest = (spec: ChatRequestSpec): ChatRequest => {
  const hat = spec.hat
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
  const { provider, model, activeTools, toolSurfaceFingerprint } = spec.run
  const past = pastAttachments(kept, spec.run.mode, spec.readBodies)
  const turnItems = hatDocuments(hat?.narrate?.turn, "turn", hat, "input")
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
  // A vendor may hold a thinking block to every byte before it, so a turn keeps the hash of all that stood there but
  // the turns: those are immutable along a branch, and read by one model alike whenever it is asked. A past turn's
  // reasoning goes back to the settings it was written under and to no others. So what was sent before it then is what
  // is sent before it now, whatever models answered in between: each block under these settings, no block of the rest.
  // Words that stand around the line and are gone from the past leave nothing Claude signed good for a later turn.
  const passing = spec.format === "anthropic" && turnItems.length + tailItems.length > 0
  const thinkingPrefix =
    spec.reasoningBack && !passing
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
            toolSurfaceFingerprint,
            systemPrompt: spec.systemPrompt,
            cutAfter: window.cut.cutAfter,
            shortened: past.shortened,
          }),
        )
      : undefined
  const pastItems = kept.flatMap((t) =>
    turnMessages(t, !!thinkingPrefix && t.run?.thinkingPrefix === thinkingPrefix, past.tag).map((rawMessage) => {
      const sameLegacy = !t.run?.format && t.run?.provider === spec.run.provider && t.run?.model === spec.run.model
      const origin = t.run?.format
        ? { format: t.run.format, model: String(t.run.model) }
        : sameLegacy
          ? { format: spec.format, model: String(t.run?.model ?? spec.run.model) }
          : undefined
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
  const lineMessage = line
    ? sourceMessage(
        { role: "user", content: line },
        "input",
        "input",
        { kind: "runtime", label: "input", rawText: line },
        "input",
      )
    : undefined
  const omitted: OmittedItem[] = []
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
  const projected = transformForTargetModel(document.messages, identity, identity, ({ messageIndex, origin }) => {
    const tr = document.traces[messageIndex]
    const source: SourceRef = tr?.source ?? tr?.spans[0]?.source ?? { kind: "story", label: "turn.reply" }
    omitted.push({
      category: "turn",
      id: `cross-model-reasoning-${messageIndex}`,
      label: source.label ?? `#${messageIndex}`,
      reason: "cross_model_reasoning",
      detail: `Signed reasoning from ${origin.replace("\0", "/")} was omitted on model handoff`,
      source,
    })
  })
  let traceIndex = 0
  const traces = document.traces.flatMap((trace, sourceIndex) =>
    transformForTargetModel([document.messages[sourceIndex]], identity, identity).length > 0
      ? [traceForMessage(trace, projected[traceIndex], traceIndex++)]
      : [],
  )
  return { ...(thinkingPrefix && { thinkingPrefix }), messages: projected, traces, omitted, window }
}

const CONTEXT_HOLE = /\{\{\s*context\s*\}\}/
const hatCallOptions = (hat: Hat | undefined): Pick<CallOptions, "deliver" | "toolChoice" | "deliverTool"> => {
  const name = hatToolName(hat)
  if (!hat || !name) return {}
  const own = (field: "description" | "param") => {
    const text = hat.tool?.[field]
    return text?.trim() && !(field === "description" && CONTEXT_HOLE.test(text))
      ? expand(text, { tool: name })
      : undefined
  }
  const [description, param] = [own("description"), own("param")]
  return {
    deliver: "tool",
    ...(hat.toolChoice && { toolChoice: hat.toolChoice }),
    deliverTool: { name, ...(description && { description }), ...(param && { param }) },
  }
}

const SYSTEM_PROMPT_INLINE_BYTES = 4 * 1024
const capOf = (n: number | undefined) => (n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined)

/** Resolved run settings frozen onto a new node. */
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
export const inheritedOf = (model: Pick<Model, "effort" | "maxOutputTokens">) => {
  const cap = capOf(model.maxOutputTokens)
  return { ...(model.effort && { effort: model.effort }), ...(cap !== undefined && { maxOutputTokens: cap }) }
}
export interface ChatModels {
  readonly resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
  ) => { readonly pair: ChatModelPair; readonly model: Model; readonly sessionId?: string }
}
