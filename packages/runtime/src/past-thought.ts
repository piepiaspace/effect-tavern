// What of a story's past reasoning goes back to its narrator: only what the model that reads it wrote itself, where its
// connection takes it back. A chat keeps the same rule by the settings each turn ran under (chat-request.ts).
import type { Format } from "@effect-tavern/provider/src/url.ts"
import type { Msg, Part } from "./fragment.ts"
import type { OmittedItem } from "./trace.ts"

/** The model a past goes to; a document none is named for shows all of it. */
export interface ThoughtReader {
  reasoningBack?: boolean
  format?: Format
  model?: string
}

const elsewhere = (m: Msg, r: ThoughtReader): boolean =>
  r.model !== undefined &&
  (m.parts ?? []).some((p) => p.type === "reasoning" && (p.writer?.format !== r.format || p.writer?.model !== r.model))

const sent = (p: Part) => {
  if (p.type === "text") return p
  const { writer: _, ...part } = p
  return part
}
/** A past message as `r` reads it, with its reasoning or as its words alone. Always its words to Claude: it signs a
 *  thinking block for every byte before it, and a story's past is written again each turn (the line's wrapper, the turn's
 *  own material), so a block sent back would be refused. */
export const pastContent = (m: Msg, r: ThoughtReader): string | Exclude<Msg["parts"], undefined> =>
  m.parts && r.reasoningBack && r.format !== "anthropic" && !elsewhere(m, r) ? m.parts.map(sent) : m.text

/** The replies whose reasoning stays behind because another model wrote it, as one omission. */
export const leftThought = (history: readonly Msg[], r: ThoughtReader): OmittedItem[] => {
  const left = r.reasoningBack ? history.filter((m) => elsewhere(m, r)) : []
  if (!left.length) return []
  const [from, to] = [left[0].nodeId, left.at(-1)!.nodeId]
  const label = from === to ? `#${from}` : `#${from}–#${to}`
  return [
    {
      category: "turn",
      id: "cross-model-reasoning",
      label,
      reason: "cross_model_reasoning",
      detail: `Reasoning of ${left.length} replies stays with the model that wrote it`,
      source: { kind: "story", label, ...(from !== undefined && { nodeId: from }) },
    },
  ]
}
