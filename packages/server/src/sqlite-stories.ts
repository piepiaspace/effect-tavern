// A story's rows: the listing and the row's own metadata, the search over each story's head line (sqlite-search.ts),
// and its log tree as log.ts's Store: a node a row, a Change written in one batch with the nodes' searchable text, the
// notes they name and the calls they file. The row keeps the head line's turns and last input, so a listing never walks
// a line.
import type { CardId, PackId, PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { isTurnInput } from "@effect-tavern/runtime/src/journal.ts"
import type { Hit, StoredStory as StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { Change, Log, Noded, Snapshot, Store } from "@effect-tavern/runtime/src/log.ts"
import type { Filed } from "@effect-tavern/runtime/src/session.ts"
import type { Database } from "bun:sqlite"
import { batch, requireRow, rows, run, type Step } from "./sqlite-batch.ts"
import { storyCalls } from "./sqlite-calls.ts"
import { noteSteps, releasedHashes } from "./sqlite-notes.ts"
import { newStory, patchStory, useCardPack } from "./sqlite-pack-edits.ts"
import {
  STORY_LIST,
  STORY_LIST_BY_CARD,
  STORY_LIST_BY_CARD_AND_ID,
  STORY_LIST_BY_ID,
  STORY_ROW,
  gcHashesSteps,
  gcSteps,
  type Row,
} from "./sqlite-queries.ts"
import { searchStories, upsertNodeTextStep } from "./sqlite-search.ts"
import { storyHead, storyRow, type StoryHead } from "./sqlite-view.ts"

// Advance the shelf order and Inspector revision even for trace-only writes in the same tick.
const nextStoryUpdate = "max(?, coalesce((select max(updated) from story), 0) + 1)"
/** Drop unrecognized reply part types on read so only `text` and `reasoning` enter runtime nodes. */
const known = <T>(n: T): T => {
  const reply = (n as { reply?: { type: string }[] }).reply
  return reply ? { ...n, reply: reply.filter((p) => p.type === "text" || p.type === "reasoning") } : n
}
/** The head line's turns and the input of its last, as the row keeps them (`stories.list`). */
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

/** `closed`: the file is closed, and a late write lands nowhere. */
export const storyStore = (db: Database, closed: () => boolean) => {
  const q = (sql: string) => db.query(sql)
  return {
    /** Stories, a card's or every card's, newest first, each with its title (the player's, or none), its star, its turns and the
     *  last of them. The turns are on the head's line (head, its parent, up to the root): the nodes with a player
     *  input, a line or a note to the narrator (a note-only turn has `text: ""`). So a greeting is not a turn, a
     *  story with only its opening has none, and a swipe (a sibling carrying the same input) is still the one turn.
     *  The last turn is the line's input node with the greatest id (a child's id is greater than its parent's), and
     *  `last` is its input: what the manager previews, since every story of a card opens on the same greeting. Every
     *  line is walked once, each node read by its key and only its input extracted. */
    stories: {
      new: newStory.bind(null, db),
      useCardPack: useCardPack.bind(null, db),
      /** The row's own columns that a request needs (identity, card, persona) and what names its turns (its title and
       *  its card's): never a walk of the story's line. */
      get: (id: StoryId): StoryHead | undefined => {
        const r = q(STORY_ROW).get(id) as Row | null
        return r ? storyHead(r) : undefined
      },
      /** The card's rows (every card's when `card` is absent), or the one of them `only` names (none when that is
       *  another card's or no story): the walk starts from that story's head alone, so one row costs one line. */
      list: (card?: string, only?: StoryId): StoryRow[] => {
        const result =
          only !== undefined
            ? card !== undefined
              ? q(STORY_LIST_BY_CARD_AND_ID).all(only, card)
              : q(STORY_LIST_BY_ID).all(only)
            : card !== undefined
              ? q(STORY_LIST_BY_CARD).all(card)
              : q(STORY_LIST).all()
        return (result as Row[]).map(storyRow)
      },
      /** A name the player gave, or none; `updated` untouched, so a rename never reorders the list. */
      title: (id: StoryId, title: string | null) => void q("update story set title = ? where id = ?").run(title, id),
      /** Starred or not; `updated` untouched like a rename. The client puts the starred first. */
      star: (id: StoryId, starred: boolean) =>
        void q("update story set starred = ? where id = ?").run(starred ? 1 : 0, id),
      /** A new story, on `persona` from its first request (the card's default pick, copied: after this it is the story's own). */
      patch: patchStory.bind(null, db),
      create: (card: CardId, persona: PersonaId | null = null, yields = false, pack: PackId | null = null): StoryId =>
        StoryId.make(
          Number(
            q(`insert into story (card, updated, persona, yields, pack) values (?, ${nextStoryUpdate}, ?, ?, ?)`).run(
              card,
              Date.now(),
              persona,
              yields ? 1 : 0,
              pack,
            ).lastInsertRowid,
          ),
        ),
      del: (id: StoryId) => {
        batch(db, [run("delete from story where id = ?", id), ...gcSteps()])
      },
      /** Several at once, one transaction: the batch cleanup. Only the card's own go (any card's when it is absent);
       *  another card's, or no story, is skipped. The ids deleted are answered. */
      delMany: (card: string | undefined, ids: readonly StoryId[]): StoryId[] => {
        const [result] = batch(db, [
          rows(
            "delete from story where id in (select value from json_each(?1)) and (?2 is null or card=?2) returning id",
            JSON.stringify(ids),
            card ?? null,
          ),
          ...gcSteps(),
        ])
        return (result as { rows: number[][] }).rows.map(([id]) => StoryId.make(id))
      },
      /** The card's stories (every card's when it is absent) whose head's line holds `q` in a player's line, a note,
       *  the prose (the text parts of the reply) or what a node told (runtime history.ts `historyOf`), one Hit per
       *  story: the earliest hit node on the line (a snippet of the field that hit, the line first, then the note, the
       *  prose, what it told), numbered by the turns up to it, and the count of hit nodes.
       *  ASCII case folds (`foldAscii`, SQLite's lower()); a blank query hits nothing. Uses FTS5 trigram recall over
       *  `node_text` for >=3-codepoint NUL-free queries and `node_text` direct scan for shorter/NUL queries. */
      search: (card: string | undefined, query: string): Hit[] => searchStories(db, card, query),
    },
    /** log.ts's Store over one story: read the tree whole, write each Change as rows in one transaction, with the calls
     *  it files (session.ts `Filed`) in the same batch, after the node's row (sqlite-calls.ts `file`). The trace never
     *  costs the node: when the calls cannot be prepared or the batch that carries them fails, the change is written
     *  alone and `lost` hears why; a failure of the change itself is still thrown. A note's body is part of the change:
     *  it lands in the same batch as the node that names it, and leaves with the last node that does. */
    store: <T extends Noded>(story: StoryId, lost?: (cause: unknown) => void): Store<T, Filed> => {
      // Track existing node IDs in SQLite for this story so brand-new appends can skip releasedHashes().
      let existingIds: Set<NodeId> | undefined
      return {
        read: (): Snapshot<T> => {
          const [storyRes, nodeRes] = batch(db, [
            requireRow(`no story ${story}`, "select head, next from story where id = ?", story),
            rows("select json from node where story = ? order by id", story),
          ])
          const [[head, next]] = (storyRes as { rows: [number | null, number][] }).rows
          const nodes = (nodeRes as { rows: [string][] }).rows.map(([json]) => known(JSON.parse(json) as T))
          existingIds = new Set(nodes.map((n) => n.id))
          return {
            nodes,
            head: head === null ? null : NodeId.make(Number(head)),
            next: NodeId.make(Number(next)),
          }
        },
        write: (c: Change<T>, log: Log<T>, filed?: Filed) => {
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
          steps.push(...noteSteps(story, landed, filed?.bodies))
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
          const allNew =
            existingIds !== undefined && dropped.length === 0 && landed.every((n) => !existingIds!.has(n.id))
          const droppedHashes = allNew ? [] : releasedHashes(db, story, dropped, landed)
          const gc = gcHashesSteps(droppedHashes)
          let trace: Step[] = []
          if (filed?.calls.length)
            try {
              trace = storyCalls(db, story).file(filed.node, filed.calls)
            } catch (cause) {
              lost?.(cause)
            }
          const commit = (batchSteps: Step[]) => {
            batch(db, batchSteps)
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
    },
  }
}
