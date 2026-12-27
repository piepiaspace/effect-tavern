import type { Message } from "./call.ts"
import type { Format } from "./url.ts"

type AssistantPart = Exclude<Extract<Message, { role: "assistant" }>["content"], string>[number]

export interface ModelIdentity {
  readonly format: Format
  readonly model: string
}

const ORIGIN = "tavern"
type OriginMetadata = { origin?: unknown; sourceContent?: unknown; sourceProviderOptions?: unknown }
const metadataOf = (message: Message): OriginMetadata | undefined => message.providerOptions?.[ORIGIN]
const optionsWithoutOrigin = (message: Message) => {
  const options = { ...message.providerOptions }
  delete options[ORIGIN]
  return Object.keys(options).length ? options : undefined
}
const identityKey = (identity: ModelIdentity) => `${identity.format}\0${identity.model}`

const hash = (value: string): string => {
  let out = 2166136261
  for (let i = 0; i < value.length; i++) out = Math.imul(out ^ value.charCodeAt(i), 16777619)
  return (out >>> 0).toString(16).padStart(8, "0")
}

/** `id` as `target` takes it, one id for one id: a legal one is itself. A step's calls are named so as they arrive
 *  (tool-step.ts), and a past call when another vendor reads it. */
export const safeId = (id: string, target: Format): string => {
  if (target === "anthropic" || target === "gemini") {
    const normalized = id.replace(/[^a-zA-Z0-9_-]/g, "_")
    const changed = normalized !== id
    if (!changed && normalized.length <= 64) return normalized
    return `${(normalized || "call").slice(0, 55)}_${hash(id)}`
  }
  const [callId, itemId] = id.split("|", 2)
  const clean = (callId || "call").replace(/[^a-zA-Z0-9_-]/g, "_")
  const changed = id.includes("|") || clean !== id
  if (!changed && clean.length <= 40) return clean
  return `${clean.slice(0, 30)}_${hash(id + (itemId ?? ""))}`
}

export interface TransformOmitted {
  readonly messageIndex: number
  readonly kind: "reasoning"
  readonly origin: string
}

/**
 * Project history onto a target wire while retaining each assistant message's origin. The origin marker stays internal
 * until `wire()` removes it, so switching back to an earlier model can reuse that model's signed reasoning.
 */
export const transformForTargetModel = (
  messages: readonly Message[],
  source: ModelIdentity,
  target: ModelIdentity,
  onOmitted?: (item: TransformOmitted) => void,
): Message[] => {
  const current = identityKey(target)
  const sourceKey = identityKey(source)
  const remap = new Map<string, string>()
  return messages.flatMap((message, messageIndex): Message[] => {
    if (message.role !== "assistant") {
      if (message.role !== "tool" || typeof message.content === "string")
        return [message.providerOptions ? { ...message, providerOptions: undefined } : message]
      return [
        {
          ...message,
          content: message.content.map((part) =>
            part.type === "tool-result"
              ? {
                  ...part,
                  toolCallId: remap.get(part.toolCallId) ?? safeId(part.toolCallId, target.format),
                  providerOptions: undefined,
                }
              : part,
          ),
          providerOptions: undefined,
        },
      ]
    }

    const metadata = metadataOf(message)
    const origin = typeof metadata?.origin === "string" ? metadata.origin : sourceKey
    const sameModel = origin === current
    let sourceContent = message.content
    if (typeof metadata?.sourceContent === "string") {
      try {
        const restored = JSON.parse(metadata.sourceContent) as unknown
        if (typeof restored === "string" || Array.isArray(restored)) sourceContent = restored as typeof message.content
      } catch {
        /* Ignore malformed internal metadata and project the visible message. */
      }
    }
    const savedOptions = metadata?.sourceProviderOptions
    const sourceOptions =
      typeof savedOptions === "object" && savedOptions !== null
        ? (savedOptions as typeof message.providerOptions)
        : optionsWithoutOrigin(message)
    if (typeof sourceContent === "string") {
      if (sameModel) return [{ ...message, content: sourceContent, providerOptions: sourceOptions }]
      return [
        {
          ...message,
          content: sourceContent,
          providerOptions: {
            [ORIGIN]: { origin, sourceContent, sourceProviderOptions: sourceOptions },
          },
        },
      ]
    }
    const currentCalls =
      typeof message.content === "string" ? [] : message.content.filter((part) => part.type === "tool-call")
    let callIndex = 0

    const content = sourceContent.flatMap((part): AssistantPart[] => {
      if (part.type === "reasoning") {
        if (sameModel) {
          const signed =
            part.providerOptions?.anthropic?.signature != null || part.providerOptions?.anthropic?.redactedData != null
          return part.text !== "" || signed ? [part] : []
        }
        onOmitted?.({ messageIndex, kind: "reasoning", origin })
        return []
      }
      if (part.type === "text") {
        const { textSignature: _textSignature, ...providerOptions } = sameModel ? (part.providerOptions ?? {}) : {}
        return [
          { ...part, ...(Object.keys(providerOptions).length ? { providerOptions } : { providerOptions: undefined }) },
        ]
      }
      if (part.type === "tool-call") {
        const id = safeId(part.toolCallId, target.format)
        remap.set(part.toolCallId, id)
        const current = currentCalls[callIndex++]
        if (current?.type === "tool-call") remap.set(current.toolCallId, id)
        remap.set(id, id)
        return [{ ...part, toolCallId: id, providerOptions: sameModel ? part.providerOptions : undefined }]
      }
      return [part]
    })
    if (content.length === 0) return []
    if (sameModel) return [{ ...message, content, providerOptions: sourceOptions }]
    return [
      {
        ...message,
        content,
        providerOptions: {
          [ORIGIN]: {
            origin,
            sourceContent: JSON.stringify(sourceContent),
            sourceProviderOptions: sourceOptions,
          },
        },
      },
    ]
  })
}

/** Mark an assistant message with the model that produced it. The marker is removed before the AI SDK sees it. */
export const withModelOrigin = (message: Message, source?: ModelIdentity): Message => {
  if (message.role !== "assistant") return message
  return {
    ...message,
    providerOptions: {
      ...message.providerOptions,
      [ORIGIN]: { origin: source ? identityKey(source) : "unknown" },
    },
  }
}

/** Remove provider-internal provenance before handing messages to the AI SDK. */
export const stripTransformMetadata = (messages: readonly Message[]): Message[] =>
  messages.map((message) => {
    if (!message.providerOptions?.[ORIGIN]) return message
    const providerOptions = { ...message.providerOptions }
    delete providerOptions[ORIGIN]
    return {
      ...message,
      ...(Object.keys(providerOptions).length ? { providerOptions } : { providerOptions: undefined }),
    }
  })

/** A stable, bounded OpenAI prompt cache key for one story/session identity. */
export const promptCacheKey = (identity: string): string =>
  identity.slice(0, 55) + (identity.length > 55 ? `-${hash(identity)}` : "")
