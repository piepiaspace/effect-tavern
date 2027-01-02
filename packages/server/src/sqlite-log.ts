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
import { mediaGcStep, nodeMediaSteps } from "./sqlite-media.ts"
import { storyCalls } from "./sqlite-calls.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"
import { mediaNamed, REFS, refSteps, releasedHashes, type Kind } from "./sqlite-refs.ts"
import { extractNodeText, nodeTextStep, type ActiveMeta, type NodeText } from "./sqlite-search.ts"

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

interface ActiveEntry {
  readonly depth: number
  readonly turn: number
}

const activeBranchOf = <T extends Noded>(
  nodes: ReadonlyMap<NodeId, T>,
  head: NodeId | null,
): Map<NodeId, ActiveEntry> => {
  const chain: T[] = []
  for (let n = head === null ? undefined : nodes.get(head); n; n = n.parent === null ? undefined : nodes.get(n.parent))
    chain.push(n)
  chain.reverse()
  const out = new Map<NodeId, ActiveEntry>()
  let turn = 0
  for (let depth = 0; depth < chain.length; depth++) {
    const n = chain[depth]
    if (isTurnInput((n as { input?: unknown }).input)) turn++
    out.set(n.id, { depth, turn })
  }
  return out
}

const NULL_ACTIVE: ActiveMeta = { depth: null, turn: null }

const setActiveSteps = (
  story: StoryId,
  entries: readonly (readonly [NodeId, ActiveEntry])[],
  guarded: boolean,
): Step[] => {
  if (!entries.length) return []
  if (entries.length === 1) {
    const [id, { depth, turn }] = entries[0]
    return [
      guarded
        ? run(
            "update node_text set active_depth = ?, active_turn = ? where story = ? and node = ? and (active_depth is not ? or active_turn is not ?)",
            depth,
            turn,
            story,
            id,
            depth,
            turn,
          )
        : run(
            "update node_text set active_depth = ?, active_turn = ? where story = ? and node = ?",
            depth,
            turn,
            story,
            id,
          ),
    ]
  }
  const payload = JSON.stringify(entries.map(([n, { depth: d, turn: t }]) => ({ n, d, t })))
  return [
    run(
      `update node_text
       set active_depth = json_extract(j.value, '$.d'), active_turn = json_extract(j.value, '$.t')
       from json_each(?) j
       where node_text.story = ? and node_text.node = json_extract(j.value, '$.n')${
         guarded
           ? " and (node_text.active_depth is not json_extract(j.value, '$.d') or node_text.active_turn is not json_extract(j.value, '$.t'))"
           : ""
       }`,
      payload,
      story,
    ),
  ]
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
  let active: Map<NodeId, ActiveEntry> | undefined
  let activeHead: NodeId | null | undefined
  let last: { id: NodeId; text: NodeText; refs?: Set<ObjectId> } | undefined
  return {
    read: (): Snapshot<T> => {
      const [storyRes, nodeRes] = readBatch(db, [
        requireRow(`no ${kind} ${story}`, "select head, next from story where id = ? and kind = ?", story, kind),
        rows("select json from node where story = ? order by id", story),
      ])
      const [[head, next]] = (storyRes as { rows: [number | null, number][] }).rows
      const prior = new Map<NodeId, readonly string[]>()
      const nodeMap = new Map<NodeId, T>()
      const nodes = (nodeRes as { rows: [string][] }).rows.map(([json]) => {
        const node = decode(json)
        prior.set(node.id, mediaNamed(kind, node))
        nodeMap.set(node.id, node)
        return node
      })
      const headId = head === null ? null : NodeId.make(Number(head))
      existing = prior
      active = activeBranchOf(nodeMap, headId)
      activeHead = headId
      last = undefined
      return {
        nodes,
        head: headId,
        next: NodeId.make(Number(next)),
      }
    },
    write: (c, log, filed) => {
      if (closed()) return
      const dropped = c.dropped ?? []
      const steps = dropped.map((id) => run("delete from node where story=? and id=?", story, id))
      const landed = c.nodes?.length ? (c.node ? [c.node, ...c.nodes] : c.nodes) : c.node ? [c.node] : []
      const landedText = landed.map(extractNodeText)
      const single = !dropped.length && landed.length === 1 ? landed[0] : undefined
      const sameNode = single !== undefined && last?.id === single.id
      const allNew = existing !== undefined && dropped.length === 0 && landed.every((n) => !existing!.has(n.id))
      const isAppendToHead =
        active !== undefined &&
        single !== undefined &&
        !active.has(single.id) &&
        single.parent === activeHead &&
        log.head === single.id
      let appendedEntry: ActiveEntry | undefined
      let sameHeadSingleActive: ActiveMeta | undefined
      let nextActive: Map<NodeId, ActiveEntry> | undefined
      if (isAppendToHead) {
        const parentEntry = activeHead === null ? { depth: -1, turn: 0 } : active!.get(activeHead!)!
        appendedEntry = { depth: parentEntry.depth + 1, turn: parentEntry.turn + landedText[0].isTurn }
      } else if (active !== undefined && dropped.length === 0 && log.head === activeHead && landed.length <= 1) {
        if (single !== undefined) {
          const prevEntry = active.get(single.id)
          if (!prevEntry) sameHeadSingleActive = NULL_ACTIVE
          else {
            const parentTurn = single.parent === null ? 0 : active.get(single.parent)!.turn
            if (landedText[0].isTurn === prevEntry.turn - parentTurn) sameHeadSingleActive = prevEntry
            else nextActive = activeBranchOf(log.nodes, log.head)
          }
        }
      } else {
        nextActive = activeBranchOf(log.nodes, log.head)
      }
      let collectMedia = dropped.length > 0
      const named = new Map<NodeId, readonly string[]>()
      const writtenNodeText = new Set<NodeId>()
      let nextText: NodeText | undefined
      for (let i = 0; i < landed.length; i++) {
        const node = landed[i]
        const extracted = landedText[i]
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
        const after = mediaNamed(kind, node)
        named.set(node.id, after)
        collectMedia ||= before.some((hash) => !after.includes(hash))
        steps.push(...nodeMediaSteps(story, node.id, before, after, filed?.mediaLease))
        if (single === node) nextText = extracted
        const activeMeta: ActiveMeta = appendedEntry ?? sameHeadSingleActive ?? nextActive?.get(node.id) ?? NULL_ACTIVE
        const prevActiveMeta = active?.get(node.id) ?? NULL_ACTIVE
        const activeUnchanged =
          active !== undefined && prevActiveMeta.depth === activeMeta.depth && prevActiveMeta.turn === activeMeta.turn
        if (!(sameNode && single === node && sameNodeText(last!.text, extracted) && activeUnchanged)) {
          steps.push(nodeTextStep(story, node.id, extracted, activeMeta))
          writtenNodeText.add(node.id)
        }
      }
      if (nextActive !== undefined) {
        if (active === undefined) {
          if (nextActive.size === 0)
            steps.push(
              run(
                "update node_text set active_depth = null, active_turn = null where story = ? and active_depth is not null",
                story,
              ),
            )
          else
            steps.push(
              run(
                "update node_text set active_depth = null, active_turn = null where story = ? and active_depth is not null and node not in (select value from json_each(?))",
                story,
                JSON.stringify([...nextActive.keys()]),
              ),
            )
          steps.push(
            ...setActiveSteps(
              story,
              [...nextActive].filter(([id]) => !writtenNodeText.has(id)),
              true,
            ),
          )
        } else {
          const droppedSet = dropped.length ? new Set(dropped) : undefined
          const cleared = [...active.keys()].filter((id) => !nextActive.has(id) && !droppedSet?.has(id))
          if (cleared.length === 1)
            steps.push(
              run(
                "update node_text set active_depth = null, active_turn = null where story = ? and node = ?",
                story,
                cleared[0],
              ),
            )
          else if (cleared.length > 1)
            steps.push(
              run(
                "update node_text set active_depth = null, active_turn = null where story = ? and node in (select value from json_each(?))",
                story,
                JSON.stringify(cleared),
              ),
            )
          const toSet = [...nextActive].filter(([id, next]) => {
            if (writtenNodeText.has(id)) return false
            const prev = active!.get(id)
            return !prev || prev.depth !== next.depth || prev.turn !== next.turn
          })
          steps.push(...setActiveSteps(story, toSet, false))
        }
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
        const results = batch(db, collectMedia ? [...batchSteps, mediaGcStep()] : batchSteps)
        if (collectMedia) releaseMedia(results.at(-1))
        last = nextLast
        if (existing !== undefined) {
          for (const id of dropped) existing.delete(id)
          for (const [id, hashes] of named) existing.set(id, hashes)
        }
        if (appendedEntry !== undefined && single !== undefined && active !== undefined) {
          active.set(single.id, appendedEntry)
          activeHead = log.head
        } else if (nextActive !== undefined) {
          active = nextActive
          activeHead = log.head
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
