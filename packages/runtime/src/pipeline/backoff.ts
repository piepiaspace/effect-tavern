// Session memory of native decision probes refused for what the story's full text says.
import type { NodeId } from "../ids.ts"

/** Turns in a row whose full-text probe was blocked before a branch stops asking. */
const BLOCKED_TURNS = 2
/** Turns a branch then goes without asking, before one probe tries again. */
const COOLDOWN_TURNS = 5

/** How a turn's full-text probes ended. One that failed for any other reason leaves nothing. */
type Mark = "skipped" | "passed" | "blocked"
const RANK: Record<Mark, number> = { skipped: 0, passed: 1, blocked: 2 }

/** Each turn's mark is kept by its node, so a branch reads its own ancestors and siblings never share a count. It
 *  lives as long as the session: never on a `Turn`, never stored. */
export const makeBlockedBackoff = () => {
  const marks = new Map<NodeId, { readonly connection: string; readonly mark: Mark }>()
  const halted = new Map<NodeId, string>()
  return {
    /** A turn starts under the id its node will have: one that landed no node leaves nothing to the next. */
    begin: (node: NodeId) => {
      marks.delete(node)
      halted.delete(node)
    },
    note: (node: NodeId, connection: string, mark: Mark) => {
      const was = marks.get(node)
      if (was?.connection === connection && RANK[was.mark] > RANK[mark]) return
      marks.set(node, { connection, mark })
    },
    /** A partial-text (`scope: "slice"`) probe was blocked on `node`: stop remaining full-text probes on this turn
     *  without writing a branch-level `"blocked"` mark that would extend or reset ancestor cooldown. */
    halt: (node: NodeId, connection: string) => void halted.set(node, connection),
    /** Whether the turn of `node`, after `path`, goes without its (remaining) full-text probes: its branch cools down,
     *  or one of its own was just blocked. `asked` bypasses ancestor cooldown, never a same-node `"blocked"` mark.
     *  Another connection or model starts afresh. */
    cooling: (
      {
        node,
        path,
        asked,
      }: { readonly node: NodeId; readonly path: readonly { readonly id: NodeId }[]; readonly asked?: boolean },
      connection: string,
    ): boolean => {
      const own = marks.get(node)
      if ((own?.connection === connection && own.mark === "blocked") || halted.get(node) === connection) return true
      if (asked) return false
      let blocked = 0
      let left = 0
      for (const { id } of path) {
        const at = marks.get(id)
        if (!at) continue
        if (at.connection !== connection || at.mark === "passed") blocked = left = 0
        else if (at.mark === "skipped") {
          if (left > 0) left--
        } else if (++blocked >= BLOCKED_TURNS) left = COOLDOWN_TURNS
      }
      return left > 0
    },
  }
}
export type BlockedBackoff = ReturnType<typeof makeBlockedBackoff>
