import { hatEntryMessages } from "./hat-messages.ts"
import type { Hat } from "./fragment.ts"
import type { OmittedItem } from "./trace.ts"

/** Native Agent turns keep Hat messages and closed tool handshakes. Delivery-only settings have no role in the
 *  harness-owned completion tool, and a terminal assistant prefill cannot precede a tool loop. */
export const projectHatForAgent = (hat: Hat | undefined): { hat?: Hat; omitted: OmittedItem[] } => {
  if (!hat) return { omitted: [] }
  const omitted: OmittedItem[] = []
  let projected: Hat = { ...hat }
  if (hat.deliver === "tool") {
    const fields = [
      ["deliver", hat.deliver],
      ["toolChoice", hat.toolChoice],
      ["tool", hat.tool],
      ["wrap", hat.wrap],
    ] as const
    for (const [field, value] of fields) {
      if (value === undefined) continue
      omitted.push({
        category: "hat",
        id: `hat.${field}`,
        label: hat.name,
        reason: "agent_protocol_incompatible",
        detail: "Agent delivery is controlled by its completion contract",
        source: {
          kind: "hat",
          hatId: hat.id,
          hatName: hat.name,
          label: field,
          rawText: typeof value === "string" ? value : JSON.stringify(value),
        },
      })
    }
    const bare = { ...projected } as Record<string, unknown>
    delete bare.deliver
    delete bare.toolChoice
    delete bare.tool
    delete bare.wrap
    projected = bare as Hat
  }
  const tail = projected.narrate?.tail
  if (tail?.length) {
    const effective = tail.flatMap((entry, index) =>
      hatEntryMessages(entry, "tail", index).map((message) => ({ entry, index, message })),
    )
    const last = effective.at(-1)
    if (last?.message.role === "assistant") {
      const kept = [...tail]
      kept.splice(last.index, 1)
      projected = { ...projected, narrate: { ...projected.narrate, tail: kept } }
      const rawText =
        last.entry.role === "tool"
          ? [last.entry.toolName, last.entry.toolInput, last.entry.reasoning, last.entry.text]
              .filter(Boolean)
              .join("\n")
          : [last.entry.reasoning, last.entry.text].filter(Boolean).join("\n")
      omitted.push({
        category: "hat",
        id: `narrate.tail[${last.index}]`,
        label: hat.name,
        reason: "agent_protocol_incompatible",
        detail: "The final assistant prefill cannot continue after an Agent tool step",
        source: {
          kind: "hat",
          hatId: hat.id,
          hatName: hat.name,
          hatStage: "narrate",
          hatSlot: "tail",
          hatIndex: last.index,
          rawText,
        },
        preview: rawText,
      })
    }
  }
  return { hat: projected, omitted }
}
