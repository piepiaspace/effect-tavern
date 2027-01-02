// Extracted node text projection and FTS5 trigram search over conversation lines. A story node's searchable text is
// its player's line, its note, its prose and what it told (runtime history.ts `historyOf`: its pre's and acts'
// narrative, its facts when it wrote no prose), so a step with no prose is found by what happened in it. A free chat's
// node (runtime chat.ts `ChatTurn`) is its line with those the player put in while it ran, its note and the text of its
// steps (`chatTurnProse`), and tells nothing: never its reasoning, its tools' arguments and results, or an attachment.
// The line of a turn that failed or was never narrated is found too, unlike in-story search (it reads the transcript):
// the timeline shows that line on its node, so a hit leads to what the player sees there.
import { chatTurnProse, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { foldAscii } from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { isTurnInput, prose as proseOf, type Turn } from "@effect-tavern/runtime/src/journal.ts"
import { historyOf } from "@effect-tavern/runtime/src/history.ts"
import type { Hit } from "@effect-tavern/runtime/src/library.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"

export interface NodeText {
  text: string
  note: string
  prose: string
  told: string
  isTurn: 0 | 1
}
/** A chat turn's opening line, then every line steered into it or queued behind it, one a line. */
const chatLines = (opening: string, steps: ChatTurn["steps"]) =>
  [opening, ...steps.flatMap((s) => (s.inputs ?? []).map((i) => i.input.text))].filter((s) => s.trim()).join("\n")

/** Extract searchable plain text and turn flag from an in-memory node, a story's `Turn` or a chat's `ChatTurn` (the
 *  one with `steps`); the v21 backfill, told v33, the v35 chat migration and v54's steered lines write the same. */
export const extractNodeText = (node: unknown): NodeText => {
  const n = node as {
    input?: { text?: unknown; note?: unknown; invoke?: unknown }
    reply?: readonly { type?: unknown; text?: unknown }[]
    steps?: unknown
  }
  const input = n.input && typeof n.input === "object" ? n.input : undefined
  const text = typeof input?.text === "string" ? input.text : ""
  const note = typeof input?.note === "string" ? input.note : ""
  const isTurn: 0 | 1 = isTurnInput(input) ? 1 : 0
  if (Array.isArray(n.steps)) {
    const chat = node as ChatTurn
    return { text: chatLines(text, chat.steps), note, prose: chatTurnProse(chat), told: "", isTurn }
  }
  const turn = { ...(node as Turn), input: { text, note }, reply: (n.reply ?? []) as Turn["reply"] }
  return {
    text,
    note,
    prose: proseOf(turn),
    told: historyOf(turn).told.join("\n"),
    isTurn,
  }
}

export const nodeTextStep = (story: StoryId, nodeId: number, { text, note, prose, told, isTurn }: NodeText): Step =>
  run(
    `insert into node_text (story, node, text, note, prose, told, is_turn) values (?, ?, ?, ?, ?, ?, ?)
     on conflict (story, node) do update set
       text = excluded.text,
       note = excluded.note,
       prose = excluded.prose,
       told = excluded.told,
       is_turn = excluded.is_turn`,
    story,
    nodeId,
    text,
    note,
    prose,
    told,
    isTurn,
  )

/** Extracted plain-text projection + external-content FTS5 trigram index over story lines. */
export const SEARCH_TABLES_SQL = `
create table if not exists node_text (
  id integer primary key,
  story integer not null,
  node integer not null,
  text text not null default '',
  note text not null default '',
  prose text not null default '',
  is_turn integer not null default 0,
  told text not null default '',
  unique (story, node),
  foreign key (story, node) references node (story, id) on delete cascade
);
create virtual table if not exists node_fts using fts5(
  text, note, prose, told,
  content='node_text',
  content_rowid='id',
  tokenize='trigram'
);
create trigger if not exists node_text_ai after insert on node_text begin
  insert into node_fts(rowid, text, note, prose, told) values (new.id, new.text, new.note, new.prose, new.told);
end;
create trigger if not exists node_text_ad after delete on node_text begin
  insert into node_fts(node_fts, rowid, text, note, prose, told) values ('delete', old.id, old.text, old.note, old.prose, old.told);
end;
create trigger if not exists node_text_au after update on node_text
when old.text is not new.text or old.note is not new.note or old.prose is not new.prose or old.told is not new.told begin
  insert into node_fts(node_fts, rowid, text, note, prose, told) values ('delete', old.id, old.text, old.note, old.prose, old.told);
  insert into node_fts(rowid, text, note, prose, told) values (new.id, new.text, new.note, new.prose, new.told);
end;`

/** What JavaScript's `trim` takes off, matching `toldLines` in SQL. */
export const SPACE =
  "char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)"

/** `json_each` term predicates shared by branch and workspace search queries. */
export const holdsAll = (field: string, termsParam: string) =>
  `not exists (select 1 from json_each(${termsParam}) t where instr(lower(${field}), t.value) = 0)`
export const holdsAny = (field: string, termsParam: string) =>
  `exists (select 1 from json_each(${termsParam}) t where instr(lower(${field}), t.value) > 0)`

/** Materialized FTS5 recall CTE scoped to one story/chat branch. */
export const branchFtsHitsCte = (storyParam: string, ftsParam: string) => `fts_hits as materialized (
  select nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  where nt.story = ${storyParam} and node_fts match ${ftsParam}
)`

/** Shared 40/120-character snippet extraction CTEs and projection reading from `fields`. */
export const snippetSelectSql = (termsParam: string, columns: string, orderBy: string) => `terms as (
  select f.*, (
    select t.value from json_each(${termsParam}) t where instr(lower(f.field), t.value) > 0 order by t.key limit 1
  ) as term
  from fields f
),
located as (
  select *, instr(lower(field), term) as at from terms
)
select ${columns},
  (case when at > 41 then '…' else '' end) ||
  substr(field, max(1, at - 40), length(term) + min(40, at - 1) + 120) ||
  (case when at + length(term) + 119 < length(field) then '…' else '' end) as snippet
from located
order by ${orderBy}`

/** v33 (#348), in the cut's one step after `migrateCausalNodes` (it reads the nodes' new shape): a node's told lines
 *  beside its text, note and prose, `historyOf`'s told lines in SQL (pre narrative, then the facts when the prose is blank, then each
 *  act's narrative, a line each), and the FTS index rebuilt over all four. */
export const migrateToldSearch = (db: Database) => {
  const columns = db.query("select name from pragma_table_info('node_text')").all() as { name: string }[]
  if (!columns.some((c) => c.name === "told")) db.exec("alter table node_text add column told text not null default ''")
  db.exec(`
drop trigger if exists node_text_ai;
drop trigger if exists node_text_ad;
drop trigger if exists node_text_au;
drop table if exists node_fts;
update node_text set told = coalesce((select group_concat(line, char(10)) from (
  select x.value as line from node n, json_each(n.json, '$.pre.narrative') x
    where n.story = node_text.story and n.id = node_text.node
  union all
  select trim(json_extract(n.json, '$.facts'), ${SPACE}) from node n
    where n.story = node_text.story and n.id = node_text.node and trim(node_text.prose, ${SPACE}) = ''
      and trim(coalesce(json_extract(n.json, '$.facts'), ''), ${SPACE}) != ''
  union all
  select x.value from node n, json_each(n.json, '$.amendments') a, json_each(a.value, '$.narrative') x
    where n.story = node_text.story and n.id = node_text.node and json_extract(a.value, '$.kind') = 'act'
)), '');
create virtual table node_fts using fts5(
  text, note, prose, told,
  content='node_text',
  content_rowid='id',
  tokenize='trigram'
);
insert into node_fts(node_fts) values('rebuild');
create trigger node_text_ai after insert on node_text begin
  insert into node_fts(rowid, text, note, prose, told) values (new.id, new.text, new.note, new.prose, new.told);
end;
create trigger node_text_ad after delete on node_text begin
  insert into node_fts(node_fts, rowid, text, note, prose, told) values ('delete', old.id, old.text, old.note, old.prose, old.told);
end;
create trigger node_text_au after update on node_text
when old.text is not new.text or old.note is not new.note or old.prose is not new.prose or old.told is not new.told begin
  insert into node_fts(node_fts, rowid, text, note, prose, told) values ('delete', old.id, old.text, old.note, old.prose, old.told);
  insert into node_fts(rowid, text, note, prose, told) values (new.id, new.text, new.note, new.prose, new.told);
end;
`)
}

const SNIPPET_BEFORE = 30
const SNIPPET_AFTER = 90
export const SEARCH_LIMIT = 50
const FTS_CANDIDATE_MULTIPLIER = 4

const folded = (col: string, fold: boolean) => (fold ? `lower(${col})` : col)

const matchExpr = (fold: boolean) =>
  `(instr(${folded("nt.text", fold)}, ?1) > 0 or instr(${folded("nt.note", fold)}, ?1) > 0 or instr(${folded("nt.prose", fold)}, ?1) > 0 or instr(${folded("nt.told", fold)}, ?1) > 0)`

/** Extract `kind` (priority: input, note, reply, told) and a 30-before / 90-after code-point snippet in SQL for only
 *  the bounded winning `(story, first_id)` rows in `ranked`, matching `extractSnippet(..., 30, 90)`. */
const snippetProjection = (fold: boolean) => `picked as (
  select
    r.story,
    r.turn,
    r.count,
    r.updated,
    case
      when instr(${folded("nt.text", fold)}, ?1) > 0 then 'input'
      when instr(${folded("nt.note", fold)}, ?1) > 0 then 'note'
      when instr(${folded("nt.prose", fold)}, ?1) > 0 then 'reply'
      else 'told'
    end as kind,
    case
      when instr(${folded("nt.text", fold)}, ?1) > 0 then nt.text
      when instr(${folded("nt.note", fold)}, ?1) > 0 then nt.note
      when instr(${folded("nt.prose", fold)}, ?1) > 0 then nt.prose
      else nt.told
    end as field
  from ranked r
  join node_text nt on nt.story = r.story and nt.node = r.first_id
),
located as (
  select story, turn, count, updated, kind, field, instr(${folded("field", fold)}, ?1) as at
  from picked
)
select
  story,
  turn,
  count,
  kind,
  (case when at > ${SNIPPET_BEFORE + 1} then '…' else '' end) ||
  substr(field, max(1, at - ${SNIPPET_BEFORE}), length(?1) + min(${SNIPPET_BEFORE}, at - 1) + ${SNIPPET_AFTER}) ||
  (case when at + length(?1) + ${SNIPPET_AFTER - 1} < length(field) then '…' else '' end) as snippet
from located
order by updated desc, story desc`

/** Which conversations a search reads: one card's stories (`?3`/`?2` the card), or every row of a kind (the kind). */
const scoped = (byCard: boolean, p: string) => (byCard ? `kind = 'story' and card = ${p}` : `kind = ${p}`)

/** FTS5 trigram recall: bound candidate stories by recency before walking head lines (stopping at `min_hit` since
 *  `parent < id` is a log-tree invariant), then limit winners before joining `node_text` to slice snippets. */
const ftsSearchSql = (byCard: boolean, fold: boolean) => `with recursive
hits as materialized (
  select nt.story, nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  join story s on s.id = nt.story
  where node_fts match ?2
    and s.${scoped(byCard, "?3")}
    and ${matchExpr(fold)}
),
candidate_stories as materialized (
  select s.id, s.head, s.turns, s.updated, min(h.id) as min_hit
  from hits h
  join story s on s.id = h.story
  where s.head is not null
  group by s.id
  order by s.updated desc, s.id desc
  limit ?4
),
line(story, id, parent, turn, is_turn, min_hit) as (
  select s.id, n.id, n.parent, s.turns, coalesce(nt.is_turn, 0), s.min_hit
  from candidate_stories s
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  where n.id >= s.min_hit
  union all
  select l.story, n.id, n.parent, l.turn - l.is_turn, coalesce(nt.is_turn, 0), l.min_hit
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
  where l.parent >= l.min_hit
),
matched as (
  select h.story, h.id, l.turn
  from hits h
  join line l on l.story = h.story and l.id = h.id
),
summary as (
  select story, min(id) as first_id, turn, count(*) as count
  from matched
  group by story
),
ranked as (
  select su.story, su.first_id, su.turn, su.count, cs.updated
  from summary su
  join candidate_stories cs on cs.id = su.story
  order by cs.updated desc, su.story desc
  limit ?5
),
${snippetProjection(fold)}`

/** Short / NUL queries walk only each story's head line without carrying text columns or re-joining `line`, honoring
 *  `story_card_updated` / `story_kind_updated` and fetching `node_text` only for the bounded winning rows. */
const shortSearchSql = (byCard: boolean, fold: boolean) => `with recursive
line(story, updated, id, parent, turn, is_turn, matched) as (
  select s.id, s.updated, n.id, n.parent, s.turns, coalesce(nt.is_turn, 0),
    case when nt.id is not null and ${matchExpr(fold)} then 1 else 0 end
  from (select id, head, turns, updated from story where ${scoped(byCard, "?2")} and head is not null) s
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  union all
  select l.story, l.updated, n.id, n.parent, l.turn - l.is_turn, coalesce(nt.is_turn, 0),
    case when nt.id is not null and ${matchExpr(fold)} then 1 else 0 end
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
),
summary as (
  select story, updated, min(id) as first_id, turn, count(*) as count
  from line
  where matched = 1
  group by story
),
ranked as (
  select story, first_id, turn, count, updated
  from summary
  order by updated desc, story desc
  limit ?3
),
${snippetProjection(fold)}`

const SEARCH_FTS_ALL = [ftsSearchSql(false, false), ftsSearchSql(false, true)] as const
const SEARCH_FTS_CARD = [ftsSearchSql(true, false), ftsSearchSql(true, true)] as const
const SEARCH_SHORT_ALL = [shortSearchSql(false, false), shortSearchSql(false, true)] as const
const SEARCH_SHORT_CARD = [shortSearchSql(true, false), shortSearchSql(true, true)] as const

const MAX_FTS_CODEPOINTS = 32
/** Enough phrases to narrow the recall; the exact check reads every term. */
export const MAX_FTS_PHRASES = 8

/** Trigram FTS5 needs >=3 code points and rejects NUL bytes; cap recall phrase length so long repetitive queries stay fast while `instr` verifies the full needle. */
export const ftsRecallPhrase = (needle: string): string | null => {
  if (needle.includes("\0")) return null
  let count = 0
  let end = 0
  for (let i = 0; i < needle.length;) {
    const cp = needle.codePointAt(i)!
    i += cp > 0xffff ? 2 : 1
    if (++count <= MAX_FTS_CODEPOINTS) end = i
    if (count >= MAX_FTS_CODEPOINTS) break
  }
  if (count < 3) return null
  return `"${needle.slice(0, end).replaceAll('"', '""')}"`
}

/** Build an FTS5 recall query from search terms, capped at `MAX_FTS_PHRASES`, or `null` if no term qualifies. */
export const ftsRecallQuery = (terms: readonly string[]): string | null => {
  const phrases = terms.flatMap((t) => ftsRecallPhrase(t) ?? []).slice(0, MAX_FTS_PHRASES)
  return phrases.length ? phrases.join(" AND ") : null
}

type SearchRow = {
  story: number
  turn: number
  count: number
  kind: Hit["kind"]
  snippet: string
}

/** Which conversations a search reads: the stories (one card's, or every card's), or the free chats. */
export type SearchScope = { readonly kind: "story"; readonly card?: string } | { readonly kind: "chat" }

/** Search conversations on their current head line, returning one Hit per matching one in a single query. */
export const searchStories = (db: Database, scope: SearchScope, query: string, limit = SEARCH_LIMIT): Hit[] => {
  const needle = foldAscii(query.trim())
  if (!needle) return []
  const cap = Math.max(1, Math.floor(limit))
  const candidateCap = cap * FTS_CANDIDATE_MULTIPLIER
  const fold = /[a-z]/.test(needle) ? 1 : 0
  const phrase = ftsRecallPhrase(needle)
  const card = scope.kind === "story" ? scope.card : undefined
  const rows = (
    phrase !== null
      ? card !== undefined
        ? db.query(SEARCH_FTS_CARD[fold]).all(needle, phrase, card, candidateCap, cap)
        : db.query(SEARCH_FTS_ALL[fold]).all(needle, phrase, scope.kind, candidateCap, cap)
      : card !== undefined
        ? db.query(SEARCH_SHORT_CARD[fold]).all(needle, card, cap)
        : db.query(SEARCH_SHORT_ALL[fold]).all(needle, scope.kind, cap)
  ) as SearchRow[]
  return rows.map((r) => ({
    id: StoryId.make(Number(r.story)),
    turn: Number(r.turn),
    kind: r.kind,
    text: r.snippet ?? "",
    count: Number(r.count),
  }))
}
