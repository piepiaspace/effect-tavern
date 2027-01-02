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

/** evidence.ts `extractSnippet` in SQL: `field` around the `needle` found `at` (from 1), an ellipsis where it was cut. */
const snippetAtSql = (needle: string, before: number, after: number) =>
  `(case when at > ${before + 1} then '…' else '' end) ||
  substr(field, max(1, at - ${before}), length(${needle}) + min(${before}, at - 1) + ${after}) ||
  (case when at + length(${needle}) + ${after - 1} < length(field) then '…' else '' end) as snippet`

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
  ${snippetAtSql("term", 40, 120)}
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

const MATCH_EXPR =
  "(instr(lower(nt.text), ?1) > 0 or instr(lower(nt.note), ?1) > 0 or instr(lower(nt.prose), ?1) > 0 or instr(lower(nt.told), ?1) > 0)"

/** The closing CTEs of a library search: each story's first hit (`found`), which of the node's fields it is in, and the
 *  snippet around it cut here, so no whole prose crosses the app's `/__db` bridge. */
const HIT_SELECT = `picked as materialized (
  select f.story, f.turn, f.count,
  case
    when instr(lower(nt.text), ?1) > 0 then 'input'
    when instr(lower(nt.note), ?1) > 0 then 'note'
    when instr(lower(nt.prose), ?1) > 0 then 'reply'
    else 'told'
  end as kind,
  case
    when instr(lower(nt.text), ?1) > 0 then nt.text
    when instr(lower(nt.note), ?1) > 0 then nt.note
    when instr(lower(nt.prose), ?1) > 0 then nt.prose
    else nt.told
  end as field
  from found f
  join node_text nt on nt.story = f.story and nt.node = f.id
),
located as materialized (
  select *, instr(lower(field), ?1) as at from picked
)
select story, turn, count, kind,
  ${snippetAtSql("?1", 30, 90)}
from located
order by story`

/** `line`: each seeded story's nodes from its head back to the root, with their turn numbers. `seed` names the story
 *  row `s`; `matched` adds a column read off the node's text `nt`. */
const headLineCte = (
  seed: string,
  matched?: string,
) => `line(story, id, parent, turn, is_turn${matched ? ", matched" : ""}) as (
  select s.id, n.id, n.parent, s.turns, coalesce(nt.is_turn, 0)${matched ? `, ${matched}` : ""}
  from ${seed}
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  union all
  select l.story, n.id, n.parent, l.turn - l.is_turn, coalesce(nt.is_turn, 0)${matched ? `, ${matched}` : ""}
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
)`

/** Which conversations a search reads: one card's stories (`?3`/`?2` the card), or every row of a kind (the kind). */
const scoped = (byCard: boolean, p: string) => (byCard ? `kind = 'story' and card = ${p}` : `kind = ${p}`)

const ftsSearchSql = (byCard: boolean) => `with recursive
hits as materialized (
  select nt.story, nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  join story s on s.id = nt.story
  where node_fts match ?2
    and s.${scoped(byCard, "?3")}
    and ${MATCH_EXPR}
),
candidate_stories as (
  select distinct story from hits
),
${headLineCte("candidate_stories cs join story s on s.id = cs.story")},
matched as (
  select h.story, h.id, l.turn
  from hits h
  join line l on l.story = h.story and l.id = h.id
),
summary as (
  select story, min(id) as first_id, count(*) as count
  from matched
  group by story
),
found as (
  select s.story, m.id, m.turn, s.count
  from summary s
  join matched m on m.story = s.story and m.id = s.first_id
),
${HIT_SELECT}`

/** Short / NUL queries walk only each story's head line over `node_text`, avoiding off-branch scans and honoring
 *  `story_card_updated` / `story_kind_updated`. */
const shortSearchSql = (byCard: boolean) => `with recursive
${headLineCte(
  `(select id, head, turns from story where ${scoped(byCard, "?2")}) s`,
  `case when nt.id is not null and ${MATCH_EXPR} then 1 else 0 end`,
)},
summary as (
  select story, min(id) as first_id, count(*) as count
  from line
  where matched = 1
  group by story
),
found as (
  select s.story, l.id, l.turn, s.count
  from summary s
  join line l on l.story = s.story and l.id = s.first_id
),
${HIT_SELECT}`

const SEARCH_FTS_ALL = ftsSearchSql(false)
const SEARCH_FTS_CARD = ftsSearchSql(true)
const SEARCH_SHORT_ALL = shortSearchSql(false)
const SEARCH_SHORT_CARD = shortSearchSql(true)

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
export const searchStories = (db: Database, scope: SearchScope, query: string): Hit[] => {
  const needle = foldAscii(query.trim())
  if (!needle) return []
  const phrase = ftsRecallPhrase(needle)
  const card = scope.kind === "story" ? scope.card : undefined
  const rows = (
    phrase !== null
      ? card !== undefined
        ? db.query(SEARCH_FTS_CARD).all(needle, phrase, card)
        : db.query(SEARCH_FTS_ALL).all(needle, phrase, scope.kind)
      : card !== undefined
        ? db.query(SEARCH_SHORT_CARD).all(needle, card)
        : db.query(SEARCH_SHORT_ALL).all(needle, scope.kind)
  ) as SearchRow[]
  return rows.map((r) => ({
    id: StoryId.make(Number(r.story)),
    turn: Number(r.turn),
    kind: r.kind,
    text: r.snippet,
    count: Number(r.count),
  }))
}
