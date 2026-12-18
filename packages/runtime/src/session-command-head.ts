import type { NodeId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import type { WireCommand, SessionCommand } from "./session-command.ts"

// The kinds whose optional `node` a caller resolves to the story head. Kept schema-free so the browser can share this
// mapping without bundling the runtime's ID codecs.
const headed = new Set([
  "swipe",
  "reword",
  "edit",
  "act",
  "setField",
  "runStage",
  "skipStage",
  "checkout",
  "setNote",
  "forgetNote",
])

/** The one mapping from what a caller sends to what the story runs: an unsaid node is `head`; one on an empty story
 *  is refused. */
export const commandAt = (c: WireCommand, head: NodeId | null): SessionCommand => {
  if (!headed.has(c.kind) || ("node" in c && c.node !== undefined)) return c as SessionCommand
  if (head === null) throw new Rejected({ message: `${c.kind}: the story has no turn to name` })
  return { ...c, node: head } as SessionCommand
}
