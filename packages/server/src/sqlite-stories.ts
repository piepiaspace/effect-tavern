// A story's rows (`kind = 'story'`): the listing and the row's own metadata, the search over each story's head line
// (sqlite-search.ts), and its log tree as log.ts's Store (sqlite-log.ts): a node a row, a Change written in one batch
// with the nodes' searchable text, the notes they name and the calls they file. The row keeps the head line's turns and
// last input, so a listing never walks a line. A free chat's rows are sqlite-chats.ts's.
import {
  turnNoteHashes,
  type NoteDeltaOp,
  type NoteRecallSnapshot,
} from "@effect-tavern/runtime/src/context-engine/notes.ts"
import type { CardId, ObjectId, PackId, PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Hit, StoredStory as StoryRow } from "@effect-tavern/runtime/src/library.ts"
import type { Noded, Store } from "@effect-tavern/runtime/src/log.ts"
import type { Filed } from "@effect-tavern/runtime/src/session.ts"
import type { Database } from "bun:sqlite"
import { hasAttachmentBlob, readAttachmentBlob } from "./sqlite-attachments.ts"
import { batch, rows, run } from "./sqlite-batch.ts"
import { mediaGcStep } from "./sqlite-media.ts"
import { logStore, nextStoryUpdate } from "./sqlite-log.ts"
import { noteSteps } from "./sqlite-notes.ts"
import { newStory, patchStory } from "./sqlite-pack-edits.ts"
import {
  STORY_LIST,
  STORY_LIST_BY_CARD,
  STORY_LIST_BY_CARD_AND_ID,
  STORY_LIST_BY_ID,
  STORY_ROW,
  gcCollectSteps,
  gcFinishSteps,
  gcStoriesCollector,
  gcStoryCollector,
  type Row,
} from "./sqlite-queries.ts"
import { searchStories } from "./sqlite-search.ts"
import { storyHead, storyRow, type StoryHead } from "./sqlite-view.ts"

/** Drop unrecognized reply part types on read so only `text` and `reasoning` enter runtime nodes. */
const known = <T>(n: T): T => {
  const reply = (n as { reply?: { type: string }[] }).reply
  return reply ? { ...n, reply: reply.filter((p) => p.type === "text" || p.type === "reasoning") } : n
}
/** `closed`: the file is closed, and a late write lands nowhere. */
export const storyStore = (
  db: Database,
  closed: () => boolean,
  released: (result: unknown) => void,
  onConfigWrite?: () => void,
) => {
  const q = (sql: string) => db.query(sql)
  const bump = () => onConfigWrite?.()
  return {
    /** Stories, a card's or every card's, newest first, each with its title (the player's, or none), its star, its turns and the
     *  last of them. The turns are on the head's line (head, its parent, up to the root): the nodes with a player
     *  input, a line or a note to the narrator (a note-only turn has `text: ""`). So a greeting is not a turn, a
     *  story with only its opening has none, and a swipe (a sibling carrying the same input) is still the one turn.
     *  The last turn is the line's input node with the greatest id (a child's id is greater than its parent's), and
     *  `last` is its input: what the manager previews, since every story of a card opens on the same greeting. Every
     *  line is walked once, each node read by its key and only its input extracted. */
    stories: {
      new: (card: CardId) => {
        const id = newStory(db, card)
        bump()
        return id
      },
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
      title: (id: StoryId, title: string | null) => {
        q("update story set title = ? where id = ? and kind = 'story'").run(title, id)
        bump()
      },
      /** Starred or not; `updated` untouched like a rename. The client puts the starred first. */
      star: (id: StoryId, starred: boolean) => {
        q("update story set starred = ? where id = ? and kind = 'story'").run(starred ? 1 : 0, id)
        bump()
      },
      /** A new story, on `persona` from its first request (the card's default pick, copied: after this it is the story's own). */
      patch: (
        id: StoryId,
        change: Parameters<typeof patchStory>[2],
        checkPersona: Parameters<typeof patchStory>[3],
      ) => {
        const res = patchStory(db, id, change, checkPersona)
        bump()
        return res
      },
      create: (card: CardId, persona: PersonaId | null = null, yields = false, pack: PackId | null = null): StoryId => {
        const id = StoryId.make(
          Number(
            q(`insert into story (card, updated, persona, yields, pack) values (?, ${nextStoryUpdate}, ?, ?, ?)`).run(
              card,
              Date.now(),
              persona,
              yields ? 1 : 0,
              pack,
            ).lastInsertRowid,
          ),
        )
        bump()
        return id
      },
      del: (id: StoryId) => {
        const results = batch(db, [
          ...gcCollectSteps([gcStoryCollector(id)]),
          run("delete from story where id = ? and kind = 'story'", id),
          ...gcFinishSteps(),
          mediaGcStep(),
        ])
        released(results.at(-1))
        bump()
      },
      /** Several at once, one transaction: the batch cleanup. Only the card's own go (any card's when it is absent);
       *  another card's, or no story, is skipped. The ids deleted are answered. */
      delMany: (card: string | undefined, ids: readonly StoryId[]): StoryId[] => {
        const idsJson = JSON.stringify(ids)
        const collect = gcCollectSteps([gcStoriesCollector(idsJson, "story", card ?? null)])
        const results = batch(db, [
          ...collect,
          rows(
            "delete from story where id in (select value from json_each(?1)) and kind = 'story' and (?2 is null or card=?2) returning id",
            idsJson,
            card ?? null,
          ),
          ...gcFinishSteps(),
          mediaGcStep(),
        ])
        released(results.at(-1))
        bump()
        return (results[collect.length] as { rows: number[][] }).rows.map(([id]) => StoryId.make(id))
      },
      /** The card's stories (every card's when it is absent) whose head's line holds `q` in a player's line, a note,
       *  the prose (the text parts of the reply) or what a node told (runtime history.ts `historyOf`), one Hit per
       *  story: the earliest hit node on the line (a snippet of the field that hit, the line first, then the note, the
       *  prose, what it told), numbered by the turns up to it, and the count of hit nodes.
       *  ASCII case folds (`foldAscii`, SQLite's lower()); a blank query hits nothing. Uses FTS5 trigram recall over
       *  `node_text` for >=3-codepoint NUL-free queries and `node_text` direct scan for shorter/NUL queries. */
      search: (card: string | undefined, query: string): Hit[] =>
        searchStories(db, card === undefined ? { kind: "story" } : { kind: "story", card }, query),
      hasAttachment: (id: StoryId, hash: ObjectId): boolean => hasAttachmentBlob(db, "story", id, hash),
      attachment: (id: StoryId, hash: ObjectId): string | undefined => readAttachmentBlob(db, "story", id, hash),
    },
    /** log.ts's Store over one story (sqlite-log.ts): the calls it files (session.ts `Filed`) in the same batch as the
     *  change, after the node's row (sqlite-calls.ts `file`). A note's body is part of the change: it lands in the same
     *  batch as the node that names it, and leaves with the last node that does. */
    store: <T extends Noded>(story: StoryId, lost?: (cause: unknown) => void): Store<T, Filed> =>
      logStore<T, Filed>(db, story, {
        kind: "story",
        closed,
        released,
        decode: (json) => known(JSON.parse(json) as T),
        edges: noteSteps,
        hashes: (node) =>
          turnNoteHashes(
            node as {
              readonly noteOps?: readonly NoteDeltaOp[]
              readonly recalledNotes?: readonly NoteRecallSnapshot[]
            },
          ),
        ...(lost && { lost }),
      }),
  }
}
