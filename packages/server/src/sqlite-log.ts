// A conversation's log tree as log.ts's Store over SQLite, a story's (sqlite-stories.ts) and a free chat's
// (sqlite-chats.ts) alike: read the tree whole, write each Change as rows in one transaction with the nodes' searchable
// text (sqlite-search.ts), the edges they name (a story's notes, a chat's blobs) with the bodies they file, the calls
// they file (sqlite-calls.ts), and the row's head line summary, so a listing never walks a line.
import { NodeId, type ObjectId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { isTurnInput } from "@effect-tavern/runtime/src/journal.ts"
import type { Log, Noded, Snapshot, Store } from "@effect-tavern/runtime/src/log.ts"
import {
  attachmentBytes,
  attachmentExcerpt,
  attachmentHashes,
  type TurnInput,
} from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Filed, FiledCall } from "@effect-tavern/runtime/src/session.ts"
import type { Database } from "bun:sqlite"
import { attachmentRefSteps, externalizeNodeAttachments } from "./sqlite-attachments.ts"
import { batch, readBatch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { mediaGcStep, nodeMediaSteps } from "./sqlite-media.ts"
import { storyCalls } from "./sqlite-calls.ts"
import { releasedHashes } from "./sqlite-notes.ts"
import { gcHashesSteps } from "./sqlite-queries.ts"
import { extractNodeText, nodeTextStep, type NodeText } from "./sqlite-search.ts"

/** Advance the shelf order and Inspector revision even for trace-only writes in the same tick. */
export const nextStoryUpdate = "max(?, coalesce((select max(updated) from story), 0) + 1)"

/** A turn's input as a listing row keeps it: a text sent with the line by its opening alone. The whole of it stays on
 *  the node, and a listing is read far more often than one. */
export const summaryInput = (input: TurnInput): TurnInput =>
  input.attachments?.some((a) => a.text !== undefined)
    ? {
        ...input,
        attachments: input.attachments.map((a) =>
          a.text === undefined
            ? a
            : {
                name: a.name,
                mediaType: a.mediaType,
                ...(a.hash && { hash: a.hash }),
                byteLen: attachmentBytes(a),
                preview: attachmentExcerpt(a),
              },
        ),
      }
    : input

/** The head line's turns and the input of its last, as the row keeps them (the listings); for chats also the earliest
 *  turn input across the log tree (`first_input`). */
const storySummary = <T extends Noded>(
  log: Log<T>,
  withFirst: boolean,
  overrides?: ReadonlyMap<NodeId, T>,
): { turns: number; lastInput: string | null; firstInput: string | null; last: unknown; first: unknown } => {
  const nodeOf = (id: NodeId) => overrides?.get(id) ?? log.nodes.get(id)
  let turns = 0
  let lastId = -1
  let lastInput: unknown = undefined
  for (
    let n = log.head === null ? undefined : nodeOf(log.head);
    n;
    n = n.parent === null ? undefined : nodeOf(n.parent)
  ) {
    const input = (n as { input?: unknown }).input
    if (isTurnInput(input)) {
      turns++
      if (n.id > lastId) {
        lastId = n.id
        lastInput = summaryInput(input as TurnInput)
      }
    }
  }
  let firstInput: unknown = undefined
  if (withFirst) {
    let firstId = Number.POSITIVE_INFINITY
    for (const raw of log.nodes.values()) {
      const n = overrides?.get(raw.id) ?? raw
      const input = (n as { input?: unknown }).input
      if (n.id < firstId && isTurnInput(input)) {
        firstId = n.id
        firstInput = summaryInput(input as TurnInput)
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
    released: releaseMedia,
    closed,
    decode,
    edges,
    hashes,
    lost,
    onCommitted,
  }: {
    released: (result: unknown) => void
    kind: "story" | "chat"
    closed: () => boolean
    decode: (json: string) => T
    edges: (story: StoryId, landed: readonly T[], bodies?: ReadonlyMap<ObjectId, string>) => Step[]
    /** Referenced blob hashes per node (story notes, chat tool/prompt blobs) so amends compute exact deltas in memory. */
    hashes?: (node: T) => readonly ObjectId[]
    lost?: (cause: unknown) => void
    /** Receives the exact SQLite-committed row summary (`RETURNING updated`) after each write batch commits. */
    onCommitted?: (summary: CommittedSummary) => void
  },
): Store<T, M> => {
  // Existing IDs and whether their JSON can name media. Skip both GC scans on ordinary appends.
  let existing: Map<NodeId, boolean> | undefined
  let last: { id: NodeId; text: NodeText; refs?: Set<ObjectId> } | undefined
  return {
    read: (): Snapshot<T> => {
      const [storyRes, nodeRes] = readBatch(db, [
        requireRow(`no ${kind} ${story}`, "select head, next from story where id = ? and kind = ?", story, kind),
        rows("select json from node where story = ? order by id", story),
      ])
      const [[head, next]] = (storyRes as { rows: [number | null, number][] }).rows
      const prior = new Map<NodeId, boolean>()
      const nodes = (nodeRes as { rows: [string][] }).rows.map(([json]) => {
        const node = decode(json)
        prior.set(node.id, json.includes("/__media/"))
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
      const steps = dropped.map((id) => run("delete from node where story=? and id=?", story, id))
      const landedRaw = c.nodes?.length ? (c.node ? [c.node, ...c.nodes] : c.nodes) : c.node ? [c.node] : []
      const attBodies = new Map<ObjectId, string>(filed?.bodies)
      const landed = landedRaw.map((n) => externalizeNodeAttachments(n, attBodies).stored)
      const single = !dropped.length && landed.length === 1 ? landed[0] : undefined
      const sameNode = single !== undefined && last?.id === single.id
      const allNew = existing !== undefined && dropped.length === 0 && landed.every((n) => !existing!.has(n.id))
      let collectMedia = dropped.length > 0
      const withMedia = new Set<NodeId>()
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
        const hadMedia = !existing || existing.get(node.id) === true
        collectMedia ||= hadMedia
        if (json.includes("/__media/")) withMedia.add(node.id)
        steps.push(...nodeMediaSteps(story, node.id, json, hadMedia, filed?.mediaLease))
        const extracted = extractNodeText(node)
        if (single === node) nextText = extracted
        if (!(sameNode && single === node && sameNodeText(last!.text, extracted)))
          steps.push(nodeTextStep(story, node.id, extracted))
      }
      const priorRefs = sameNode ? last!.refs : undefined
      const nextRefs =
        single && hashes
          ? new Set([...hashes(single), ...attachmentHashes((single as { input?: TurnInput }).input)])
          : undefined
      const refsUnchanged =
        (priorRefs !== undefined && nextRefs !== undefined && sameSet(priorRefs, nextRefs)) ||
        (allNew && nextRefs !== undefined && nextRefs.size === 0)
      if (!refsUnchanged) {
        const bodies = attBodies.size ? attBodies : filed?.bodies
        const filteredBodies = priorRefs && bodies ? new Map([...bodies].filter(([id]) => !priorRefs.has(id))) : bodies
        steps.push(...edges(story, landed, filteredBodies), ...attachmentRefSteps(story, landed, filteredBodies))
      }
      const {
        turns,
        lastInput,
        firstInput,
        last: lastVal,
        first: firstVal,
      } = storySummary(log, kind === "chat", landed.length ? new Map(landed.map((n) => [n.id, n])) : undefined)
      const updateIdx = steps.length
      steps.push(
        kind === "chat"
          ? onCommitted
            ? rows(
                `update story set head=?, next=?, updated=${nextStoryUpdate}, turns=?, last_input=?, first_input=? where id=? returning updated`,
                log.head,
                log.next,
                Date.now(),
                turns,
                lastInput,
                firstInput,
                story,
              )
            : run(
                `update story set head=?, next=?, updated=${nextStoryUpdate}, turns=?, last_input=?, first_input=? where id=?`,
                log.head,
                log.next,
                Date.now(),
                turns,
                lastInput,
                firstInput,
                story,
              )
          : run(
              `update story set head=?, next=?, updated=${nextStoryUpdate}, turns=?, last_input=? where id=?`,
              log.head,
              log.next,
              Date.now(),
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
          for (const n of landed) existing.set(n.id, withMedia.has(n.id))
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
