// A conversation's log tree as log.ts's Store over SQLite, a story's (sqlite-stories.ts) and a free chat's
// (sqlite-chats.ts) alike: read the tree whole, write each Change as rows in one transaction with the nodes' searchable
// text (sqlite-search.ts), the edges they name (a story's notes, a chat's blobs) with the bodies they file, the calls
// they file (sqlite-calls.ts), and the row's head line summary, so a listing never walks a line.
import { NodeId, type ObjectId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { isTurnInput } from "@effect-tavern/runtime/src/journal.ts"
import type { Log, Noded, Snapshot, Store } from "@effect-tavern/runtime/src/log.ts"
import type { Filed, FiledCall } from "@effect-tavern/runtime/src/session.ts"
import type { Database } from "bun:sqlite"
import { batch, readBatch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { mediaGcCollectSteps, mediaGcFinishStep, mediaGcNodesCollector, nodeMediaSteps } from "./sqlite-media.ts"
import { storyCalls } from "./sqlite-calls.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"
import { mediaNamed, REFS, refSteps, releasedHashes, type Kind } from "./sqlite-refs.ts"
import { extractNodeText, nodeTextStep, type NodeText } from "./sqlite-search.ts"

/** Advance the shelf order and Inspector revision even for trace-only writes in the same tick. */
export const nextStoryUpdate = "max(?, coalesce((select max(updated) from story), 0) + 1)"

/** The head line's turns and the input of its last, as the row keeps them (the listings); for chats also the earliest
 *  turn input across the log tree (`first_input`). */
const storySummary = <T extends Noded>(
  log: Log<T>,
  withFirst: boolean,
): { turns: number; lastInput: string | null; firstInput: string | null; last: unknown; first: unknown } => {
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
  let firstInput: unknown = undefined
  if (withFirst) {
    let firstId = Number.POSITIVE_INFINITY
    for (const n of log.nodes.values()) {
      const input = (n as { input?: unknown }).input
      if (n.id < firstId && isTurnInput(input)) {
        firstId = n.id
        firstInput = input
        if (firstId === 0) break
      }
    }
  }
  return {
    turns,
    lastInput: lastInput === undefined ? null : JSON.stringify(lastInput),
    firstInput: firstInput === undefined ? null : JSON.stringify(firstInput),
    last: lastInput ?? null,
    first: firstInput ?? null,
  }
}

export interface CommittedSummary {
  readonly updated: number
  readonly turns: number
  readonly last: unknown
  readonly first: unknown
}

const sameNodeText = (a: NodeText, b: NodeText): boolean =>
  a.isTurn === b.isTurn && a.text === b.text && a.note === b.note && a.prose === b.prose && a.told === b.told

const sameSet = (a: ReadonlySet<ObjectId>, b: ReadonlySet<ObjectId>): boolean => {
  if (a.size !== b.size) return false
  for (const x of a) if (!b.has(x)) return false
  return true
}

/** What a change files: a story's or a chat's calls, and the bodies its nodes name (runtime session.ts `Filed`). */
export type Filing = Filed<FiledCall>

/** One conversation's log over its rows, of the `kind` it must be (a row of the other kind is no such conversation).
 *  `decode` reads a node's json. The trace never costs the node: when the calls cannot be prepared or the batch that
 *  carries them fails, the change is written alone and `lost` hears why; a failure of the change itself is still thrown.
 *  `closed`: the file is closed, and a late write lands nowhere. */
export const logStore = <T extends Noded, M extends Filing>(
  db: Database,
  story: StoryId,
  {
    kind,
    released: releaseMedia,
    closed,
    decode,
    lost,
    onCommitted,
  }: {
    released: (result: unknown) => void
    kind: Kind
    closed: () => boolean
    decode: (json: string) => T
    lost?: (cause: unknown) => void
    /** Receives the exact SQLite-committed row summary (`RETURNING updated`) after each write batch commits. */
    onCommitted?: (summary: CommittedSummary) => void
  },
): Store<T, M> => {
  // Existing IDs and the stored objects each names, so an ordinary append asks for no GC scan.
  let existing: Map<NodeId, readonly string[]> | undefined
  let last: { id: NodeId; text: NodeText; refs?: Set<ObjectId> } | undefined
  return {
    read: (): Snapshot<T> => {
      const [storyRes, nodeRes] = readBatch(db, [
        requireRow(`no ${kind} ${story}`, "select head, next from story where id = ? and kind = ?", story, kind),
        rows("select json from node where story = ? order by id", story),
      ])
      const [[head, next]] = (storyRes as { rows: [number | null, number][] }).rows
      const prior = new Map<NodeId, readonly string[]>()
      const nodes = (nodeRes as { rows: [string][] }).rows.map(([json]) => {
        const node = decode(json)
        prior.set(node.id, mediaNamed(kind, node))
        return node
      })
      existing = prior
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
      const landed = c.nodes?.length ? (c.node ? [c.node, ...c.nodes] : c.nodes) : c.node ? [c.node] : []
      const single = !dropped.length && landed.length === 1 ? landed[0] : undefined
      const sameNode = single !== undefined && last?.id === single.id
      const allNew = existing !== undefined && dropped.length === 0 && landed.every((n) => !existing!.has(n.id))
      const named = new Map<NodeId, readonly string[]>()
      const mediaNodes: number[] = [...dropped]
      for (const node of landed) {
        const before = existing?.get(node.id) ?? []
        const after = mediaNamed(kind, node)
        named.set(node.id, after)
        if (before.some((hash) => !after.includes(hash))) mediaNodes.push(node.id)
      }
      const collectMedia = mediaNodes.length > 0
      const steps: Step[] = [
        ...(collectMedia ? mediaGcCollectSteps([mediaGcNodesCollector(story, mediaNodes)]) : []),
        ...dropped.map((id) => run("delete from node where story=? and id=?", story, id)),
      ]
      let nextText: NodeText | undefined
      for (const node of landed) {
        const json = JSON.stringify(node)
        // REPLACE deletes the row and cascades to the trace that an amendment must keep.
        steps.push(
          run(
            `insert into node (story, id, parent, json) values (?, ?, ?, ?)
             on conflict (story, id) do update set parent=excluded.parent, json=excluded.json`,
            story,
            node.id,
            node.parent,
            json,
          ),
        )
        const before = existing?.get(node.id) ?? []
        const after = named.get(node.id)!
        steps.push(...nodeMediaSteps(story, node.id, before, after, filed?.mediaLease))
        const extracted = extractNodeText(node)
        if (single === node) nextText = extracted
        if (!(sameNode && single === node && sameNodeText(last!.text, extracted)))
          steps.push(nodeTextStep(story, node.id, extracted))
      }
      if (kind === "chat" && filed?.checkpoint === null)
        steps.push(run("delete from agent_checkpoint where story=? and node=?", story, filed.node))
      else if (kind === "chat" && filed?.checkpoint)
        steps.push(
          run(
            `insert into agent_checkpoint(story,node,run_id,generation,json) values(?,?,?,?,?)
             on conflict(story,node) do update set run_id=excluded.run_id,generation=excluded.generation,json=excluded.json`,
            story,
            filed.node,
            filed.checkpoint.runId,
            filed.checkpoint.generation,
            JSON.stringify(filed.checkpoint.json),
          ),
        )
      const priorRefs = sameNode ? last!.refs : undefined
      const nextRefs = single && new Set(REFS[kind].flatMap((r) => r.hashes(single)))
      const refsUnchanged =
        (priorRefs !== undefined && nextRefs !== undefined && sameSet(priorRefs, nextRefs)) ||
        (allNew && nextRefs !== undefined && nextRefs.size === 0)
      if (!refsUnchanged) {
        const bodies = filed?.bodies
        steps.push(
          ...refSteps(
            kind,
            story,
            landed,
            priorRefs && bodies ? new Map([...bodies].filter(([id]) => !priorRefs.has(id))) : bodies,
          ),
        )
      }
      const { turns, lastInput, firstInput, last: lastVal, first: firstVal } = storySummary(log, kind === "chat")
      const updateIdx = steps.length
      const [updated, now] = filed?.quiet ? ["max(updated, ?)", 0] : [nextStoryUpdate, Date.now()]
      steps.push(
        kind === "chat"
          ? onCommitted
            ? rows(
                `update story set head=?, next=?, updated=${updated}, turns=?, last_input=?, first_input=? where id=? returning updated`,
                log.head,
                log.next,
                now,
                turns,
                lastInput,
                firstInput,
                story,
              )
            : run(
                `update story set head=?, next=?, updated=${updated}, turns=?, last_input=?, first_input=? where id=?`,
                log.head,
                log.next,
                now,
                turns,
                lastInput,
                firstInput,
                story,
              )
          : run(
              `update story set head=?, next=?, updated=${updated}, turns=?, last_input=? where id=?`,
              log.head,
              log.next,
              now,
              turns,
              lastInput,
              story,
            ),
      )
      // Replacing a node preserves its calls. Only refs it ceased to name can become garbage; skip vacuum on turn commits.
      const released = refsUnchanged
        ? []
        : priorRefs && nextRefs
          ? [...priorRefs].filter((id) => !nextRefs.has(id))
          : allNew
            ? []
            : releasedHashes(db, story, dropped, landed)
      const gc = gcHashesSteps(released, 0)
      let trace: Step[] = []
      if (filed?.calls.length)
        try {
          trace = storyCalls(db, story).file(filed.node, filed.calls)
        } catch (cause) {
          lost?.(cause)
        }
      const nextLast =
        single && nextText
          ? { id: single.id, text: nextText, ...(nextRefs && { refs: nextRefs }) }
          : dropped.length === 0 && landed.length === 0
            ? last
            : undefined
      const commit = (batchSteps: Step[]) => {
        const results = batch(db, collectMedia ? [...batchSteps, mediaGcFinishStep()] : batchSteps)
        if (collectMedia) releaseMedia(results.at(-1))
        last = nextLast
        if (existing !== undefined) {
          for (const id of dropped) existing.delete(id)
          for (const [id, hashes] of named) existing.set(id, hashes)
        }
        if (onCommitted && kind === "chat") {
          const updatedRow = (results[updateIdx] as { rows?: [number][] } | undefined)?.rows?.[0]
          if (updatedRow) onCommitted({ updated: Number(updatedRow[0]), turns, last: lastVal, first: firstVal })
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
