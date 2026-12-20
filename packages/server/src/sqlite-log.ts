// A conversation's log tree as log.ts's Store over SQLite, a story's (sqlite-stories.ts) and a free chat's
// (sqlite-chats.ts) alike: read the tree whole, write each Change as rows in one transaction with the nodes' searchable
// text (sqlite-search.ts), the edges they name (a story's notes, a chat's blobs) with the bodies they file, the calls
// they file (sqlite-calls.ts), and the row's head line summary, so a listing never walks a line.
import { NodeId, type ObjectId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { isTurnInput } from "@effect-tavern/runtime/src/journal.ts"
import type { Log, Noded, Snapshot, Store } from "@effect-tavern/runtime/src/log.ts"
import type { Filed, FiledCall } from "@effect-tavern/runtime/src/session.ts"
import type { Database } from "bun:sqlite"
import { batch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { storyCalls } from "./sqlite-calls.ts"
import { releasedHashes } from "./sqlite-notes.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"
import { upsertNodeTextStep } from "./sqlite-search.ts"

/** Advance the shelf order and Inspector revision even for trace-only writes in the same tick. */
export const nextStoryUpdate = "max(?, coalesce((select max(updated) from story), 0) + 1)"

/** The head line's turns and the input of its last, as the row keeps them (the listings). */
const storySummary = <T extends Noded>(log: Log<T>): { turns: number; lastInput: string | null } => {
  let turns = 0
  let lastId = -1
  let lastInput: unknown = undefined
  for (
    let n = log.head === null ? undefined : log.nodes.get(log.head);
    n;
    n = n.parent === null ? undefined : log.nodes.get(n.parent)
  ) {
    const input = (n as { input?: unknown }).input
    if (isTurnInput(input)) {
      turns++
      if (n.id > lastId) {
        lastId = n.id
        lastInput = input
      }
    }
  }
  return { turns, lastInput: lastInput === undefined ? null : JSON.stringify(lastInput) }
}

/** What a holder files beside a change (runtime session.ts `Filed`, chat-store.ts `ChatFiled`). */
/** What a change files: a story's or a chat's calls, and the bodies its nodes name (runtime session.ts `Filed`). */
export type Filing = Filed<FiledCall>

/** One conversation's log over its rows, of the `kind` it must be (a row of the other kind is no such conversation).
 *  `decode` reads a node's json; `edges` are the steps that file the bodies a change carries and the edges its landed
 *  nodes name now, after their rows. The trace never costs the node: when the calls cannot be prepared or the batch
 *  that carries them fails, the change is written alone and `lost` hears why; a failure of the change itself is still
 *  thrown. `closed`: the file is closed, and a late write lands nowhere. */
export const logStore = <T extends Noded, M extends Filing>(
  db: Database,
  story: StoryId,
  {
    kind,
    closed,
    decode,
    edges,
    hashes,
    lost,
  }: {
    kind: "story" | "chat"
    closed: () => boolean
    decode: (json: string) => T
    edges: (story: StoryId, landed: readonly T[], bodies?: ReadonlyMap<ObjectId, string>) => Step[]
    /** A chat checkpoints the same node at each tool step. Its previous edges are known after the first write. */
    hashes?: (node: T) => readonly ObjectId[]
    lost?: (cause: unknown) => void
  },
): Store<T, M> => {
  // Track existing node IDs in SQLite for this story so brand-new appends can skip releasedHashes().
  let existingIds: Set<NodeId> | undefined
  let last: { id: NodeId; refs: Set<ObjectId> } | undefined
  return {
    read: (): Snapshot<T> => {
      const [storyRes, nodeRes] = batch(db, [
        requireRow(`no ${kind} ${story}`, "select head, next from story where id = ? and kind = ?", story, kind),
        rows("select json from node where story = ? order by id", story),
      ])
      const [[head, next]] = (storyRes as { rows: [number | null, number][] }).rows
      const nodes = (nodeRes as { rows: [string][] }).rows.map(([json]) => decode(json))
      existingIds = new Set(nodes.map((n) => n.id))
      last = undefined
      return {
        nodes,
        head: head === null ? null : NodeId.make(Number(head)),
        next: NodeId.make(Number(next)),
      }
    },
    write: (c, log, filed) => {
      if (closed()) return
      const dropped = c.dropped ?? []
      const steps = dropped.map((id) => run("delete from node where story=? and id=?", story, id))
      const landed = c.nodes?.length ? (c.node ? [c.node, ...c.nodes] : c.nodes) : c.node ? [c.node] : []
      for (const node of landed)
        // REPLACE deletes the row and cascades to the trace that an amendment must keep.
        steps.push(
          run(
            `insert into node (story, id, parent, json) values (?, ?, ?, ?)
             on conflict (story, id) do update set parent=excluded.parent, json=excluded.json`,
            story,
            node.id,
            node.parent,
            JSON.stringify(node),
          ),
          upsertNodeTextStep(story, node.id, node),
        )
      const single = hashes && !dropped.length && landed.length === 1 ? landed[0] : undefined
      const prior = single && last?.id === single.id ? last.refs : undefined
      const next = single && hashes && { id: single.id, refs: new Set(hashes(single)) }
      const bodies = filed?.bodies
      steps.push(
        ...edges(story, landed, prior && bodies ? new Map([...bodies].filter(([id]) => !prior.has(id))) : bodies),
      )
      const { turns, lastInput } = storySummary(log)
      steps.push(
        run(
          `update story set head=?, next=?, updated=${nextStoryUpdate}, turns=?, last_input=? where id=?`,
          log.head,
          log.next,
          Date.now(),
          turns,
          lastInput,
          story,
        ),
      )
      const allNew = existingIds !== undefined && dropped.length === 0 && landed.every((n) => !existingIds!.has(n.id))
      // Replacing a node preserves its calls. Only the tool refs it ceased to name can become garbage.
      const gc = gcHashesSteps(
        prior && next
          ? [...prior].filter((id) => !next.refs.has(id))
          : allNew
            ? []
            : releasedHashes(db, story, dropped, landed),
      )
      let trace: Step[] = []
      if (filed?.calls.length)
        try {
          trace = storyCalls(db, story).file(filed.node, filed.calls)
        } catch (cause) {
          lost?.(cause)
        }
      const commit = (batchSteps: Step[]) => {
        batch(db, batchSteps)
        last = next
        if (existingIds !== undefined) {
          for (const id of dropped) existingIds.delete(id)
          for (const n of landed) existingIds.add(n.id)
        }
      }
      if (!trace.length) {
        commit([...steps, ...gc])
        return
      }
      try {
        commit([...steps, ...trace, ...gc])
      } catch (cause) {
        // the batch rolled back whole: the change alone next, and what that throws is the change's own failure
        commit([...steps, ...gc])
        lost?.(cause)
      }
    },
  }
}
