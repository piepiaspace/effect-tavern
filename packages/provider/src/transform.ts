import type { Message } from "./call.ts"
import type { Format } from "./url.ts"

type AssistantPart = Exclude<Extract<Message, { role: "assistant" }>["content"], string>[number]

export interface ModelIdentity {
  readonly format: Format
  readonly model: string
}

const ORIGIN = "tavern"
const originOf = (message: Message): string | undefined => {
  const value = message.providerOptions?.[ORIGIN]?.origin
  return typeof value === "string" ? value : undefined
}
const identityKey = (identity: ModelIdentity) => `${identity.format}\0${identity.model}`

const hash = (value: string): string => {
  let out = 2166136261
  for (let i = 0; i < value.length; i++) out = Math.imul(out ^ value.charCodeAt(i), 16777619)
  return (out >>> 0).toString(16).padStart(8, "0")
}

const safeId = (id: string, target: Format): string => {
  if (target === "anthropic" || target === "gemini") {
    const normalized = id.replace(/[^a-zA-Z0-9_-]/g, "_")
    return normalized.length <= 64 ? normalized : `${normalized.slice(0, 55)}_${hash(id)}`
  }
  if (!id.includes("|") && id.length <= 40) return id
  const [callId, itemId] = id.split("|", 2)
  const prefix = (callId || "call").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 30)
  return `${prefix}_${hash(id + (itemId ?? ""))}`
}

/**
 * Project history onto a target wire while retaining each assistant message's origin. The origin marker stays internal
 * until `wire()` removes it, so switching back to an earlier model can reuse that model's signed reasoning.
 */
export const transformForTargetModel = (
  messages: readonly Message[],
  source: ModelIdentity,
  target: ModelIdentity,
): Message[] => {
  const current = identityKey(target)
  const sourceKey = identityKey(source)
  const remap = new Map<string, string>()
  return messages.flatMap((message): Message[] => {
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

    const origin = originOf(message) ?? sourceKey
    const sameModel = origin === current
    if (typeof message.content === "string") {
      const providerOptions = { ...(sameModel ? message.providerOptions : {}), [ORIGIN]: { origin } }
      return [{ ...message, providerOptions }]
    }

    const content = message.content.flatMap((part): AssistantPart[] => {
      if (part.type === "reasoning") {
        if (!sameModel) return []
        const signed =
          part.providerOptions?.anthropic?.signature != null || part.providerOptions?.anthropic?.redactedData != null
        return part.text !== "" || signed ? [part] : []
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
        remap.set(id, id)
        return [{ ...part, toolCallId: id, providerOptions: sameModel ? part.providerOptions : undefined }]
      }
      return [part]
    })
    if (content.length === 0) return []
    const providerOptions = { ...(sameModel ? message.providerOptions : {}), [ORIGIN]: { origin } }
    return [{ ...message, content, providerOptions }]
  })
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
