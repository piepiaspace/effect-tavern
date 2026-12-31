// What was observed of a free chat's turns, as its next request reads it once they have left the window: gathered off the
// branch's own nodes, so a sibling's never shows, and said as one message. How it is written: chat-observe.ts.
import type { ChatTurn } from "./chat.ts"
import type { NodeId } from "./ids.ts"
import type { RetiredSummaryItem } from "./retired-window.ts"
import { tokens } from "./tokens.ts"

interface ObservedStretch extends RetiredSummaryItem {
  readonly text: string
}

/** Estimated token cost of the `<observations>` wrapper tag and header line. */
export const OBSERVATIONS_WRAPPER_TOKENS = tokens(
  "<observations>\nA record of earlier exchanges in this conversation, oldest first. They came before the messages below.\n</observations>",
)

/** The observations that stand on `turns` (a branch, oldest first), in order. A stretch that a later one read whole again,
 *  as a branch forked inside it leaves behind, is said once, in the later one's words. */
export const observationsIn = (turns: readonly ChatTurn[]): ObservedStretch[] => {
  const told = new Set<NodeId>()
  const out: ObservedStretch[] = []
  for (const { observation } of turns.toReversed()) {
    if (!observation || observation.nodeIds.every((id) => told.has(id))) continue
    for (const id of observation.nodeIds) told.add(id)
    if (observation.text) out.push({ ...observation, tokens: tokens(`\n${observation.text}\n`) })
  }
  return out.reverse()
}

/** `items` as the model is told them; none: no message. */
export const observationsText = (items: readonly ObservedStretch[]): string | undefined =>
  items.length
    ? [
        "<observations>",
        "A record of earlier exchanges in this conversation, oldest first. They came before the messages below.",
        ...items.map((o) => `\n${o.text.replace(/<(\/?observations)(?![\w-])/gi, "‹$1")}`),
        "</observations>",
      ].join("\n")
    : undefined
