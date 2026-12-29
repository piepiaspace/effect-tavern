// A hat's entries as the messages they send, the one rule the narrate document (request.ts) and a chat that wears a hat
// (chat-request.ts) share: a role message as its text, an assistant's written reasoning as a reasoning part before its
// text, a tool handshake as its call and its result. A blank entry sends nothing; and the hat as the protocol check
// meets it, which the server's chat session and the client's Run settings both ask before a request. Browser-safe.
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { NARRATIVE_TOOL } from "@effect-tavern/provider/src/deliver.ts"
import type { ProtocolHat } from "@effect-tavern/provider/src/protocol.ts"
import { safeId } from "@effect-tavern/provider/src/transform.ts"
import { hatHasToolHandshake, hatToolName, type Hat, type HatEntry } from "./fragment.ts"
import { expand } from "./names.ts"

/** The lead line under tool delivery; `{{tool}}` is the tool's name. */
export const DELIVER =
  "Deliver your entire reply by calling the {{tool}} tool with the complete text in its text argument; write nothing outside the call."

/** What a hat's delivery says before the scene: nothing when the prose is the reply itself. */
export const deliverLine = (hat: Hat | undefined): string | undefined =>
  hat?.deliver === "tool" ? expand(DELIVER, { tool: hatToolName(hat) ?? NARRATIVE_TOOL }) : undefined

/** A handshake's written arguments as the call's input: an object as written, anything else kept raw. */
const parseToolInput = (raw: string | undefined): Record<string, unknown> => {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
    return { raw }
  } catch {
    return { raw }
  }
}

/** One entry of a hat slot as it goes out (none when blank). A handshake's call id is its own, as every vendor takes it
 *  (Chat Completions' rule is the narrowest), else one named by the slot and the entry's index there, so the same hat
 *  sends the same bytes every request. */
export const hatEntryMessages = (m: HatEntry, slot: string, index: number): Message[] => {
  if (m.role === "tool") {
    const toolName = m.toolName.trim()
    if (!toolName) return []
    const toolCallId = safeId(m.toolCallId?.trim() || `hat_call_${slot}_${index}`, "openai-compatible")
    return [
      {
        role: "assistant",
        content: [
          ...(m.reasoning?.trim() ? [{ type: "reasoning" as const, text: m.reasoning }] : []),
          { type: "tool-call" as const, toolCallId, toolName, input: parseToolInput(m.toolInput) },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value: m.text } }],
      },
    ]
  }
  const reasoning = m.role === "assistant" && m.reasoning?.trim() ? m.reasoning : undefined
  if (!m.text.trim() && !reasoning) return []
  if (reasoning)
    return [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: reasoning },
          ...(m.text.trim() ? [{ type: "text" as const, text: m.text }] : []),
        ],
      },
    ]
  return [{ role: m.role, content: m.text }]
}

/** A whole slot's messages, in the hat's order. */
export const hatSlotMessages = (entries: readonly HatEntry[] | undefined, slot: string): Message[] =>
  (entries ?? []).flatMap((m, i) => hatEntryMessages(m, slot, i))

/** The hat as the protocol check meets it (provider protocol.ts): its delivery, whether its tail leaves the request in a
 *  prefill, whether it writes tool handshakes. */
export const hatProtocol = (hat: Hat | undefined): ProtocolHat | undefined =>
  hat && {
    ...(hat.deliver && { deliver: hat.deliver }),
    prefill: hatSlotMessages(hat.narrate?.tail, "tail").at(-1)?.role === "assistant",
    handshake: hatHasToolHandshake(hat),
  }
