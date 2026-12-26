import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { Hat, HatEntry } from "./fragment.ts"
import { hatEntryMessages } from "./hat-messages.ts"
import type { DocumentMessage } from "./document-builder.ts"
import type { SourceRef, Span } from "./trace.ts"

export const sourceMessage = (
  message: Message,
  zone: DocumentMessage["zone"],
  subzone: DocumentMessage["subzone"],
  source: SourceRef,
  kind: Span["kind"],
): DocumentMessage => {
  const text = typeof message.content === "string" ? message.content : ""
  return {
    message,
    zone,
    subzone,
    source,
    spans: text ? [{ start: 0, end: text.length, kind, source }] : [],
    ...(!text && { wholeMessage: true }),
  }
}

export const hatDocuments = (
  entries: readonly HatEntry[] | undefined,
  slot: "lead" | "head" | "turn" | "tail",
  hat: Hat | undefined,
  zone: DocumentMessage["zone"],
): DocumentMessage[] =>
  (entries ?? []).flatMap((entry, index) => {
    const rawText =
      entry.role === "tool"
        ? [entry.toolName, entry.toolInput, entry.reasoning, entry.text].filter(Boolean).join("\n")
        : [entry.reasoning, entry.text].filter(Boolean).join("\n")
    const source: SourceRef = {
      kind: "hat",
      ...(hat && { hatId: hat.id, hatName: hat.name }),
      hatStage: "narrate",
      hatSlot: slot,
      hatIndex: index,
      rawText,
    }
    return hatEntryMessages(entry, slot, index).map((message) =>
      sourceMessage(message, zone, `hat-${slot}`, source, "hat"),
    )
  })
