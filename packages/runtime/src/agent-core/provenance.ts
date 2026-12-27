import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { SourceRef } from "../trace.ts"

const messageSources = new WeakMap<Message, SourceRef>()

/** Attach a non-wire `SourceRef` to a built-in AgentCore message (closing / incomplete / steering / followUp). */
export const tagMessageSource = <M extends Message>(message: M, source: SourceRef): M => {
  messageSources.set(message, source)
  return message
}

export const messageSourceOf = (message: Message): SourceRef | undefined => messageSources.get(message)
