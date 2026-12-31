// A free chat's rows (`kind = 'chat'`, sqlite-conversations.ts): the listing and the row's own metadata beside the
// stories', its run settings (runtime chat.ts `ChatSettings`, the `chat` column) and the incident grant only the host
// writes (`chat_grant`), the search over each chat's head line (sqlite-search.ts), and its log tree as log.ts's Store
// (sqlite-log.ts): a ChatTurn a row, written with its searchable text, the blobs it names (sqlite-refs.ts) and the
// calls it files, the same Inspector trace as a story's (sqlite-calls.ts). Every write is one batch: one crossing of the
// app's /__db bridge.
import {
  CHAT_SETTING_KEYS,
  normalizeChatSettingsPatch,
  storedChatSettings,
  type ChatIncidentGrant,
  type ChatInput,
  type ChatSettings,
  type ChatSettingsPatch,
  type ChatTurn,
} from "@effect-tavern/runtime/src/chat.ts"
import type { ChatCheckpoint, ChatFiled, ChatStore } from "@effect-tavern/runtime/src/chat-store.ts"
import { NodeId, StoryId, type ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import { isTurnInput } from "@effect-tavern/runtime/src/journal.ts"
import type { Hit, StoredChat } from "@effect-tavern/runtime/src/library.ts"
import type { Database } from "bun:sqlite"
import { batch, rows, run, type Step } from "./sqlite-batch.ts"
import {
  mediaGcCollectSteps,
  mediaGcFinishStep,
  mediaGcStoriesCollector,
  mediaGcStoryCollector,
  nodeMediaSteps,
} from "./sqlite-media.ts"
import { logStore, nextStoryUpdate, type CommittedSummary } from "./sqlite-log.ts"
import { storyCalls } from "./sqlite-calls.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import {
  BOUND_TO,
  CHAT_LIST,
  CHAT_LIST_BOUND,
  CHAT_LIST_BY_ID,
  CHAT_LIST_NEWEST,
  gcCollectSteps,
  gcFinishSteps,
  gcStoriesCollector,
  gcStoryCollector,
  type Row,
} from "./sqlite-queries.ts"
import { mediaNamed, namedBodies, namesBlob, NEW_CHAT, refSteps } from "./sqlite-refs.ts"
import { extractNodeText, searchStories } from "./sqlite-search.ts"
import { objects } from "./sqlite-view.ts"

/** A row of the chat listing (sqlite-queries.ts `CHAT_LIST`). */
const chatRow = (r: Row): StoredChat => ({
  kind: "chat",
  id: StoryId.make(Number(r["id"])),
  card: null,
  title: (r["title"] as string | null) ?? null,
  starred: r["starred"] === 1,
  settings: JSON.parse(r["chat"] as string) as ChatSettings,
  updated: r["updated"] as number,
  turns: r["turns"] as number,
  last: r["last"] ? (JSON.parse(r["last"] as string) as ChatInput) : null,
  first: r["first"] ? (JSON.parse(r["first"] as string) as ChatInput) : null,
  incident:
    r["grantStory"] == null
      ? null
      : { conversation: StoryId.make(Number(r["grantStory"])), node: NodeId.make(Number(r["grantNode"])) },
})

/** A chat's own metadata as one change: a title (null: none), a star, and its settings a setting at a time
 *  (`ChatSettingsPatch`). Never the incident grant. */
export interface ChatPatch {
  readonly title?: string | null
  readonly starred?: boolean
  readonly settings?: ChatSettingsPatch
}

/** The SQL that applies a settings patch to the `chat` column, and its parameters: a setting taken off is removed,
 *  one given is set whole, each as it is stored (chat.ts `normalizeChatSettingsPatch`: a value that normalizes to
 *  nothing takes its setting off). Only the settings `CHAT_SETTING_KEYS` names are read off the patch. */
const settingsUpdate = (raw: ChatSettingsPatch): { sql: string; params: string[] } | undefined => {
  const patch = normalizeChatSettingsPatch(raw)
  const gone = CHAT_SETTING_KEYS.filter((k) => patch[k] === null)
  const set = CHAT_SETTING_KEYS.filter((k) => patch[k] !== undefined && patch[k] !== null)
  if (!gone.length && !set.length) return undefined
  const removed = gone.length ? `json_remove(chat, ${gone.map((k) => `'$.${k}'`).join(", ")})` : "chat"
  const sql = set.length ? `json_set(${removed}, ${set.map((k) => `'$.${k}', json(?)`).join(", ")})` : removed
  return { sql, params: set.map((k) => JSON.stringify(patch[k])) }
}

/** `closed`: the file is closed, and a late write lands nowhere. */
export const chatStore = (db: Database, closed: () => boolean, released: (result: unknown) => void = () => {}) => {
  const q = (sql: string) => db.query(sql)
  const chats = {
    /** Every free chat, newest first, each with its title (the player's, or none), its star, its settings, its turns
     *  and the last of them, as a story's row keeps them (sqlite-log.ts `storySummary`). */
    list: (): StoredChat[] => (q(CHAT_LIST).all() as Row[]).map(chatRow),
    /** One chat's row; none when the id is no chat (a story's included). */
    get: (id: StoryId): StoredChat | undefined => {
      const r = q(CHAT_LIST_BY_ID).get(id) as Row | null
      return r ? chatRow(r) : undefined
    },
    /** A new chat on `settings`, and its first node (id 0, a root, the head) in the same transaction: a chat is
     *  never an empty row. `bodies` are the blobs that node names (a long system prompt, an attachment). */
    create: (
      settings: ChatSettings,
      first: Omit<ChatTurn, "id" | "parent">,
      bodies?: ReadonlyMap<ObjectId, string>,
    ): { chat: StoredChat; node: ChatTurn } => {
      const node: ChatTurn = { ...first, id: NodeId.make(0), parent: null }
      const text = extractNodeText(node)
      const firstInput = isTurnInput(node.input) ? JSON.stringify(node.input) : null
      const json = JSON.stringify(node)
      const newest = "(select max(id) from story)"
      const [row] = objects(
        batch(db, [
          run(
            `insert into story (kind, card, updated, chat, head, next, turns, last_input, first_input)
               values ('chat', null, ${nextStoryUpdate}, ?, 0, 1, ?, ?, ?)`,
            Date.now(),
            JSON.stringify(storedChatSettings(settings)),
            firstInput !== null ? 1 : 0,
            firstInput,
            firstInput,
          ),
          run(`insert into node (story, id, parent, json) values (${newest}, 0, null, ?)`, json),
          ...nodeMediaSteps(NEW_CHAT, node.id, [], mediaNamed("chat", node)),
          run(
            `insert into node_text (story, node, text, note, prose, told, is_turn) values (${newest}, 0, ?, ?, ?, '', ?)`,
            text.text,
            text.note,
            text.prose,
            text.isTurn,
          ),
          ...refSteps("chat", NEW_CHAT, [node], bodies),
          rows(CHAT_LIST_NEWEST),
        ]).at(-1),
      )
      return { chat: chatRow(row), node }
    },
    /** A chat opened on a failed story call: no line yet, its incident grant bound by the host and its `settings`, in
     *  one batch with the row read back. The one chat already bound to the same call (the conversation, the node, the
     *  call's sequence number) is answered instead, as it stands: a second click opens the first. */
    bound: (settings: ChatSettings, grant: ChatIncidentGrant): StoredChat => {
      const key = [grant.conversationId, grant.nodeId, grant.callSeq ?? -1] as const
      const [row] = objects(
        batch(db, [
          run(
            `insert into story (kind, card, updated, chat, chat_grant, head, next)
               select 'chat', null, ${nextStoryUpdate.replace("?", "?4")}, ?5, ?6, null, 0
               where not exists (select 1 from story where ${BOUND_TO})`,
            ...key,
            Date.now(),
            JSON.stringify(storedChatSettings(settings)),
            JSON.stringify(grant),
          ),
          rows(CHAT_LIST_BOUND, ...key),
        ]).at(-1),
      )
      return chatRow(row)
    },
    /** One chat's title, star and settings in one batch with the row read back; none when the id is no chat. A
     *  rename or a star leaves `updated` alone, so neither reorders the list; a settings change is a change of the
     *  chat's and moves it up. */
    patch: (id: StoryId, change: ChatPatch): StoredChat | undefined => {
      const steps: Step[] = []
      if (change.title !== undefined)
        steps.push(run("update story set title=? where id=? and kind='chat'", change.title, id))
      if (change.starred !== undefined)
        steps.push(run("update story set starred=? where id=? and kind='chat'", change.starred ? 1 : 0, id))
      const settings = change.settings && settingsUpdate(change.settings)
      if (settings)
        steps.push(
          run(
            `update story set chat=${settings.sql}, updated=${nextStoryUpdate} where id=? and kind='chat'`,
            ...settings.params,
            Date.now(),
            id,
          ),
        )
      const [row] = objects(batch(db, [...steps, rows(CHAT_LIST_BY_ID, id)]).at(-1))
      return row && chatRow(row)
    },
    /** A model's title, set only while the chat still has the title it was asked over (`over`, null: none), so a name
     *  the player gave meanwhile stands; `updated` stays, as a rename leaves it. The title the chat has now; undefined
     *  when the id is no chat. */
    entitle: (id: StoryId, title: string, over: string | null): string | null | undefined => {
      if (closed()) return undefined
      const [row] = objects(
        batch(db, [
          run("update story set title=? where id=? and kind='chat' and title is ?", title, id, over),
          rows("select title from story where id=? and kind='chat'", id),
        ]).at(-1),
      )
      return row && (row["title"] as string | null)
    },
    /** The incident a chat was opened on (runtime chat.ts `ChatIncidentGrant`): null when none, undefined when the id
     *  is no chat. The host's alone to read and to write; no settings patch reaches it. */
    grant: (id: StoryId): ChatIncidentGrant | null | undefined => {
      const r = q("select chat_grant from story where id=? and kind='chat'").get(id) as {
        chat_grant: string | null
      } | null
      return r ? (r.chat_grant === null ? null : (JSON.parse(r.chat_grant) as ChatIncidentGrant)) : undefined
    },
    /** Planned suspensions only. Pending runs never receive a checkpoint and remain subject to the orphan sweep. */
    checkpoints: (id: StoryId): ChatCheckpoint[] =>
      (
        q("select story,node,run_id,generation,json from agent_checkpoint where story=? order by node").all(id) as {
          story: number
          node: number
          run_id: string
          generation: number
          json: string
        }[]
      ).map((row) => ({
        story: row.story,
        node: row.node,
        runId: row.run_id,
        generation: row.generation,
        json: JSON.parse(row.json),
      })),
    /** A suspended run is claimed with a generation CAS. A stale or duplicate answer returns undefined. */
    claimCheckpoint: (id: StoryId, node: NodeId, runId: string, generation: number): ChatCheckpoint | undefined => {
      const [row] = objects(
        batch(db, [
          rows(
            `update agent_checkpoint set generation=generation+1
             where story=? and node=? and run_id=? and generation=?
             returning story,node,run_id,generation,json`,
            id,
            node,
            runId,
            generation,
          ),
        ]).at(-1),
      )
      return row
        ? {
            story: Number(row.story),
            node: Number(row.node),
            runId: String(row.run_id),
            generation: Number(row.generation),
            json: JSON.parse(String(row.json)),
          }
        : undefined
    },
    /** Binds (or with null lifts) a chat's incident grant; false when the id is no chat. */
    bindGrant: (id: StoryId, grant: ChatIncidentGrant | null): boolean =>
      q("update story set chat_grant=? where id=? and kind='chat'").run(
        grant === null ? null : JSON.stringify(grant),
        id,
      ).changes > 0,
    /** Gone with its nodes, their calls and edges (by cascade) and every blob no other edge keeps; false when the id
     *  is no chat. */
    del: (id: StoryId): boolean => {
      const collect = [...gcCollectSteps([gcStoryCollector(id)]), ...mediaGcCollectSteps([mediaGcStoryCollector(id)])]
      const results = batch(db, [
        ...collect,
        rows("delete from story where id=? and kind='chat' returning id", id),
        ...gcFinishSteps(),
        mediaGcFinishStep(),
      ])
      released(results.at(-1))
      return (results[collect.length] as { rows: unknown[] }).rows.length > 0
    },
    /** Several at once, one transaction: the chats among `ids` go, a story's id or no row is skipped. The ids
     *  deleted are answered. */
    delMany: (ids: readonly StoryId[]): StoryId[] => {
      const idsJson = JSON.stringify(ids)
      const collect = [
        ...gcCollectSteps([gcStoriesCollector(idsJson, "chat", null)]),
        ...mediaGcCollectSteps([mediaGcStoriesCollector(idsJson, "chat", null)]),
      ]
      const results = batch(db, [
        ...collect,
        rows("delete from story where id in (select value from json_each(?)) and kind='chat' returning id", idsJson),
        ...gcFinishSteps(),
        mediaGcFinishStep(),
      ])
      released(results.at(-1))
      return (results[collect.length] as { rows: number[][] }).rows.map(([id]) => StoryId.make(id))
    },
    /** The chats whose head's line holds `q` in a line, a note or the text of a step, one Hit per chat, as the
     *  stories' search reads (sqlite-search.ts). */
    search: (query: string): Hit[] => searchStories(db, { kind: "chat" }, query),
    /** Whether this chat's own nodes name `hash` (without reading the blob body). */
    hasBlob: (id: StoryId, hash: ObjectId): boolean => namesBlob(db, "chat", id, hash),
    /** The bodies of the blobs this chat's nodes name, by hash (a tool card or an attachment opened in full); a hash
     *  it does not name is left out. */
    blobs: (id: StoryId, hashes: readonly ObjectId[]): ReadonlyMap<ObjectId, string> =>
      namedBodies(db, "chat", id, hashes),
  }
  return {
    chats,
    /** One chat as runtime chat-store.ts's `ChatStore`: its log, the calls it files in the same batch as the change,
     *  after the node's row, and the blobs it names landing with the first node that names them and leaving with the
     *  last; its settings off its row, patched a setting at a time; its grant, read at each call. */
    chatStore: (
      story: StoryId,
      lost?: (cause: unknown) => void,
      onCommitted?: (summary: CommittedSummary) => void,
    ): ChatStore => ({
      ...logStore<ChatTurn, ChatFiled>(db, story, {
        kind: "chat",
        closed,
        released,
        decode: (json) => JSON.parse(json) as ChatTurn,
        ...(lost && { lost }),
        ...(onCommitted && { onCommitted }),
      }),
      readBlobs: (hashes) => chats.blobs(story, hashes),
      settings: {
        read: () => chats.get(story)?.settings ?? {},
        patch: (patch) => chats.patch(story, { settings: patch })?.settings ?? {},
      },
      grant: () => chats.grant(story) ?? undefined,
      checkpoints: () => chats.checkpoints(story),
      callsForNode: (node) => storyCalls<ChatCall>(db, story).get(node),
      claimCheckpoint: (node, runId, generation) => chats.claimCheckpoint(story, node, runId, generation),
    }),
  }
}
