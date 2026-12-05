// Extracted node text projection and FTS5 trigram search over story lines.
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Hit } from "@effect-tavern/runtime/src/library.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"

/** ASCII case folded, exactly what SQLite's lower() does: the query and the text fold the same way on both sides,
 *  and a fold never changes a string's length (JS's toLowerCase can: İ becomes two code units), so an index found
 *  in the folded text is an index in the text. */
export const fold = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase())

/** A window of `text` around the first `q` (both folded), with ellipses where cut. */
const snippet = (text: string, q: string, before = 30, after = 90): string => {
  const i = fold(text).indexOf(q)
  if (i < 0) return text.slice(0, before + after)
  const start = Math.max(0, i - before)
  const end = Math.min(text.length, i + q.length + after)
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
}

/** Shared turn-counting predicate for both `story.turns` and `node_text.is_turn` so they never drift. */
export const isTurnInput = (input: unknown): boolean => {
  if (!input || typeof input !== "object") return false
  const i = input as { text?: unknown; note?: unknown; invoke?: unknown }
  return (
    (typeof i.text === "string" && i.text !== "") ||
    (i.note !== undefined && i.note !== null) ||
    (Array.isArray(i.invoke) && i.invoke.length > 0)
  )
}

/** Extract searchable plain text and turn flag from an in-memory node (matching the v21 backfill SQL). */
export const extractNodeText = (node: unknown): { text: string; note: string; prose: string; isTurn: 0 | 1 } => {
  const n = node as {
    input?: { text?: unknown; note?: unknown; invoke?: unknown }
    reply?: readonly { type?: unknown; text?: unknown }[]
  }
  const input = n.input && typeof n.input === "object" ? n.input : undefined
  const text = typeof input?.text === "string" ? input.text : ""
  const note = typeof input?.note === "string" ? input.note : ""
  const isTurn: 0 | 1 = isTurnInput(input) ? 1 : 0
  let prose = ""
  if (Array.isArray(n.reply)) {
    for (const p of n.reply) {
      if (p && p.type === "text" && typeof p.text === "string") prose += p.text
    }
  }
  return { text, note, prose, isTurn }
}

export const upsertNodeTextStep = (story: StoryId, nodeId: number, node: unknown): Step => {
  const { text, note, prose, isTurn } = extractNodeText(node)
  return run(
    `insert into node_text (story, node, text, note, prose, is_turn) values (?, ?, ?, ?, ?, ?)
     on conflict (story, node) do update set
       text = excluded.text,
       note = excluded.note,
       prose = excluded.prose,
       is_turn = excluded.is_turn`,
    story,
    nodeId,
    text,
    note,
    prose,
    isTurn,
  )
}

/** v21 (#321): extracted plain-text projection + external-content FTS5 trigram index, backfilled in one exec. */
export const migrateNodeSearch = `
create table if not exists node_text (
  id integer primary key,
  story integer not null,
  node integer not null,
  text text not null default '',
  note text not null default '',
  prose text not null default '',
  is_turn integer not null default 0,
  unique (story, node),
  foreign key (story, node) references node (story, id) on delete cascade
);
create virtual table if not exists node_fts using fts5(
  text, note, prose,
  content='node_text',
  content_rowid='id',
  tokenize='trigram'
);
insert or ignore into node_text (story, node, text, note, prose, is_turn)
  select
    n.story,
    n.id,
    coalesce(json_extract(n.json, '$.input.text'), ''),
    coalesce(json_extract(n.json, '$.input.note'), ''),
    coalesce(
      (select group_concat(json_extract(p.value, '$.text'), '')
         from json_each(n.json, '$.reply') p
         where json_extract(p.value, '$.type') = 'text'),
      ''
    ),
    case
      when coalesce(json_extract(n.json, '$.input.text'), '') != ''
        or json_extract(n.json, '$.input.note') is not null
        or coalesce(json_array_length(json_extract(n.json, '$.input.invoke')), 0) > 0
      then 1
      else 0
    end
  from node n;
insert into node_fts(node_fts) values('rebuild');
create trigger if not exists node_text_ai after insert on node_text begin
  insert into node_fts(rowid, text, note, prose) values (new.id, new.text, new.note, new.prose);
end;
create trigger if not exists node_text_ad after delete on node_text begin
  insert into node_fts(node_fts, rowid, text, note, prose) values ('delete', old.id, old.text, old.note, old.prose);
end;
create trigger if not exists node_text_au after update on node_text
when old.text is not new.text or old.note is not new.note or old.prose is not new.prose begin
  insert into node_fts(node_fts, rowid, text, note, prose) values ('delete', old.id, old.text, old.note, old.prose);
  insert into node_fts(rowid, text, note, prose) values (new.id, new.text, new.note, new.prose);
end;
`

const MATCH_EXPR = "(instr(lower(nt.text), ?1) > 0 or instr(lower(nt.note), ?1) > 0 or instr(lower(nt.prose), ?1) > 0)"

const FIELD_SELECT = `
  case
    when instr(lower(nt.text), ?1) > 0 then 'input'
    when instr(lower(nt.note), ?1) > 0 then 'note'
    else 'reply'
  end as kind,
  case
    when instr(lower(nt.text), ?1) > 0 then nt.text
    when instr(lower(nt.note), ?1) > 0 then nt.note
    else nt.prose
  end as field`

const ftsSearchSql = (byCard: boolean) => `with recursive
hits as materialized (
  select nt.story, nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  ${byCard ? "join story s on s.id = nt.story" : ""}
  where node_fts match ?2
    ${byCard ? "and s.card = ?3" : ""}
    and ${MATCH_EXPR}
),
candidate_stories as (
  select distinct story from hits
),
line(story, id, parent, turn, is_turn) as (
  select s.id, n.id, n.parent, s.turns, coalesce(nt.is_turn, 0)
  from candidate_stories cs
  join story s on s.id = cs.story
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  union all
  select l.story, n.id, n.parent, l.turn - l.is_turn, coalesce(nt.is_turn, 0)
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
),
matched as (
  select h.story, h.id, l.turn
  from hits h
  join line l on l.story = h.story and l.id = h.id
),
summary as (
  select story, min(id) as first_id, count(*) as count
  from matched
  group by story
)
select s.story, m.turn, s.count, ${FIELD_SELECT}
from summary s
join matched m on m.story = s.story and m.id = s.first_id
join node_text nt on nt.story = s.story and nt.node = s.first_id
order by s.story`

/** Short / NUL queries walk only each story's head line over `node_text`, avoiding off-branch scans and honoring `story_card_updated`. */
const shortSearchSql = (byCard: boolean) => `with recursive
line(story, id, parent, turn, is_turn, matched) as (
  select s.id, n.id, n.parent, s.turns, coalesce(nt.is_turn, 0),
    case when nt.id is not null and ${MATCH_EXPR} then 1 else 0 end
  from story s
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  ${byCard ? "where s.card = ?2" : ""}
  union all
  select l.story, n.id, n.parent, l.turn - l.is_turn, coalesce(nt.is_turn, 0),
    case when nt.id is not null and ${MATCH_EXPR} then 1 else 0 end
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
),
summary as (
  select story, min(id) as first_id, count(*) as count
  from line
  where matched = 1
  group by story
)
select s.story, l.turn, s.count, ${FIELD_SELECT}
from summary s
join line l on l.story = s.story and l.id = s.first_id
join node_text nt on nt.story = s.story and nt.node = s.first_id
order by s.story`

const SEARCH_FTS_ALL = ftsSearchSql(false)
const SEARCH_FTS_CARD = ftsSearchSql(true)
const SEARCH_SHORT_ALL = shortSearchSql(false)
const SEARCH_SHORT_CARD = shortSearchSql(true)

const MAX_FTS_CODEPOINTS = 32

/** Trigram FTS5 needs >=3 code points and rejects NUL bytes; cap recall phrase length so long repetitive queries stay fast while `instr` verifies the full needle. */
const ftsRecallPhrase = (needle: string): string | null => {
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

type SearchRow = {
  story: number
  turn: number
  count: number
  kind: Hit["kind"]
  field: string
}

/** Search stories on their current head line, returning one Hit per matching story in a single query. */
export const searchStories = (db: Database, card: string | undefined, query: string): Hit[] => {
  const needle = fold(query.trim())
  if (!needle) return []
  const phrase = ftsRecallPhrase(needle)
  const rows = (
    phrase !== null
      ? card !== undefined
        ? db.query(SEARCH_FTS_CARD).all(needle, phrase, card)
        : db.query(SEARCH_FTS_ALL).all(needle, phrase)
      : card !== undefined
        ? db.query(SEARCH_SHORT_CARD).all(needle, card)
        : db.query(SEARCH_SHORT_ALL).all(needle)
  ) as SearchRow[]
  return rows.map((r) => ({
    id: StoryId.make(Number(r.story)),
    turn: Number(r.turn),
    kind: r.kind,
    text: snippet(r.field ?? "", needle),
    count: Number(r.count),
  }))
}
