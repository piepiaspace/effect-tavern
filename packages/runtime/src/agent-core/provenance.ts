import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { SourceRef } from "../trace.ts"

const MESSAGE_SOURCE = Symbol.for("tavern/messageSource")

/** Attach a non-wire, non-enumerable `SourceRef` to a built-in AgentCore message (closing / incomplete / steering /
 *  followUp). Preserved across `zoned` / `compileCache` / `uncompileCache` clones and invisible to JSON/deepEqual. */
export const tagMessageSource = <M extends Message>(message: M, source: SourceRef): M => {
  Object.defineProperty(message, MESSAGE_SOURCE, { value: source, enumerable: false, configurable: true })
  return message
}

export const messageSourceOf = (message: Message): SourceRef | undefined =>
  (message as unknown as Record<symbol, SourceRef | undefined>)[MESSAGE_SOURCE]
