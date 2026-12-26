import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { MessageSubzone, MessageTrace, MessageZone, SourceRef, Span } from "./trace.ts"

export interface SpanWriter {
  raw(text: string): void
  push(text: string, kind: Span["kind"], source: SourceRef): void
  readonly spans: Span[]
  text(): string
}

/** Build prompt text and keep every authored range attached to its source. */
export const spanWriter = (): SpanWriter => {
  let buf = ""
  const spans: Span[] = []
  return {
    raw(text) {
      buf += text
    },
    push(text, kind, source) {
      const start = buf.length
      buf += text
      const end = buf.length
      if (end > start) spans.push({ start, end, kind, source })
    },
    spans,
    text: () => buf,
  }
}

export interface DocumentMessage {
  readonly message: Message
  readonly zone: MessageZone
  readonly subzone: MessageSubzone
  readonly spans?: readonly Span[]
  readonly source?: SourceRef
  readonly wholeMessage?: boolean
}

const partSummary = (parts: readonly unknown[]) => {
  let textCount = 0
  let reasoningCount = 0
  let reasoningChars = 0
  let toolCallCount = 0
  let toolResultCount = 0
  let chars = 0
  for (const value of parts) {
    if (typeof value !== "object" || value === null) continue
    const part = value as { type?: unknown; text?: unknown; toolName?: unknown; input?: unknown; output?: unknown }
    if (part.type === "reasoning") {
      reasoningCount++
      if (typeof part.text === "string") {
        reasoningChars += part.text.length
        chars += part.text.length
      }
    } else if (part.type === "text") {
      textCount++
      if (typeof part.text === "string") chars += part.text.length
    } else if (part.type === "tool-call") {
      toolCallCount++
      const nameLength = typeof part.toolName === "string" ? part.toolName.length : 0
      const args = typeof part.input === "string" ? part.input : (JSON.stringify(part.input) ?? "")
      chars += nameLength + (args ? args.length + 1 : 0)
    } else if (part.type === "tool-result") {
      toolResultCount++
      if (typeof part.output === "object" && part.output !== null) {
        const out = part.output as { value?: unknown }
        const value = typeof out.value === "string" ? out.value : (JSON.stringify(out.value) ?? "")
        chars += value.length
      }
    }
  }
  return {
    chars,
    partSummary: {
      textCount,
      reasoningCount,
      reasoningChars,
      ...(toolCallCount && { toolCallCount }),
      ...(toolResultCount && { toolResultCount }),
    },
  }
}

/** Keep a source trace aligned with a provider projection that may remove assistant parts or whole messages. */
export const traceForMessage = (trace: MessageTrace, message: Message, index: number): MessageTrace => {
  const text = typeof message.content === "string" ? undefined : partSummary(message.content)
  const contentKind = typeof message.content === "string" ? "text" : "parts"
  return {
    ...trace,
    index,
    role: message.role,
    contentKind,
    chars: typeof message.content === "string" ? message.content.length : text!.chars,
    ...(text ? { partSummary: text.partSummary } : { partSummary: undefined }),
  }
}

/** One request document's messages and 1:1 source traces. */
export class DocumentBuilder {
  readonly messages: Message[] = []
  readonly traces: MessageTrace[] = []

  add({ message, zone, subzone, spans = [], source, wholeMessage }: DocumentMessage): Message {
    const index = this.messages.length
    this.messages.push(message)
    const isText = typeof message.content === "string"
    const info = isText
      ? { chars: (message.content as string).length }
      : partSummary(message.content as readonly unknown[])
    this.traces.push({
      index,
      zone,
      subzone,
      role: message.role,
      contentKind: isText ? "text" : "parts",
      chars: info.chars,
      ...("partSummary" in info && { partSummary: info.partSummary }),
      ...(wholeMessage && { wholeMessage: true }),
      ...(source && { source }),
      spans,
    })
    return message
  }

  addText(
    message: Message,
    zone: MessageZone,
    subzone: MessageSubzone,
    source: SourceRef,
    kind: Span["kind"],
  ): Message {
    const text = typeof message.content === "string" ? message.content : ""
    const spans = text.length ? [{ start: 0, end: text.length, kind, source }] : []
    return this.add({ message, zone, subzone, source, spans, ...(!text && { wholeMessage: true }) })
  }
}
