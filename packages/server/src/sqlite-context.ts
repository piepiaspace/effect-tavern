// SQLite StoryContextPort adapter reusing `node_text` + `node_fts` (single-query pushdown, /__db compatible).
import {
  clampLimit,
  clampMaxBytes,
  clampRadius,
  decodeEvidenceCursor,
  encodeEvidenceCursor,
  packSearchHits,
  packWindowTurns,
  searchTerms,
  type HistorySearchHit,
  type HistoryWindowTurn,
  type StoryContextPort,
} from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { toldLines } from "@effect-tavern/runtime/src/projection.ts"
import type { Database } from "bun:sqlite"
import { readNoteBodies } from "./sqlite-notes.ts"
import { ftsRecallPhrase, SPACE } from "./sqlite-search.ts"

/** `ordered`: the anchor (?2) and its ancestors in story ?1 with their text and turn number; `step` counts back from
 *  the anchor. A node's line and note read as runtime history.ts `historyOf` reads them: only where it was narrated
 *  (its prose not blank), never the intent of a turn that failed or was never narrated. */
const BRANCH_CTE = `ancestors(id, parent, step) as (
  select n.id, n.parent, 0
  from node n
  where n.story = ?1 and n.id = ?2
  union all
  select n.id, n.parent, a.step + 1
  from ancestors a
  join node n on n.story = ?1 and n.id = a.parent
),
ordered as (
  select
    a.id,
    a.step,
    case when trim(coalesce(nt.prose, ''), ${SPACE}) = '' then '' else coalesce(nt.text, '') end as text,
    case when trim(coalesce(nt.prose, ''), ${SPACE}) = '' then '' else coalesce(nt.note, '') end as note,
    coalesce(nt.prose, '') as prose,
    coalesce(nt.told, '') as told,
    sum(coalesce(nt.is_turn, 0)) over (order by a.step desc rows between unbounded preceding and current row) as turn
  from ancestors a
  left join node_text nt on nt.story = ?1 and nt.node = a.id
)`

// The terms are one JSON array (?3), so the statement is the same for any number of them.
const holdsAll = (field: string) =>
  `not exists (select 1 from json_each(?3) t where instr(lower(${field}), t.value) = 0)`
const holdsAny = (field: string) => `exists (select 1 from json_each(?3) t where instr(lower(${field}), t.value) > 0)`

/** evidence.ts `matchTerms` in SQL, over one page of the branch, newest first: the snippet is cut here so full prose
 *  never crosses the MyGo `/__db` sync bridge. */
const branchSearchSql = (fts: boolean) => `with recursive
${BRANCH_CTE},
${
  fts
    ? `fts_hits as materialized (
  select nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  where nt.story = ?1 and node_fts match ?6
),
`
    : ""
}page as materialized (
  select o.*
  from ordered o
  where not exists (
    select 1 from json_each(?3) t
    where instr(lower(o.text), t.value) = 0
      and instr(lower(o.note), t.value) = 0
      and instr(lower(o.prose), t.value) = 0
      and instr(lower(o.told), t.value) = 0
  )${fts ? " and o.id in (select id from fts_hits)" : ""}
  order by o.step
  limit ?4 offset ?5
),
kinds as (
  select p.*, case
    when ${holdsAll("p.text")} then 'input'
    when ${holdsAll("p.note")} then 'note'
    when ${holdsAll("p.prose")} then 'reply'
    when ${holdsAll("p.told")} then 'told'
    when ${holdsAny("p.text")} then 'input'
    when ${holdsAny("p.note")} then 'note'
    when ${holdsAny("p.prose")} then 'reply'
    else 'told'
  end as kind
  from page p
),
fields as (
  select id, step, turn, kind, case kind when 'input' then text when 'note' then note when 'reply' then prose else told end as field
  from kinds
),
terms as (
  select f.*, (
    select t.value from json_each(?3) t where instr(lower(f.field), t.value) > 0 order by t.key limit 1
  ) as term
  from fields f
),
located as (
  select *, instr(lower(field), term) as at from terms
)
select id, turn, kind,
  (case when at > 41 then '…' else '' end) ||
  substr(field, max(1, at - 40), length(term) + min(40, at - 1) + 120) ||
  (case when at + length(term) + 119 < length(field) then '…' else '' end) as snippet
from located
order by step`

const BRANCH_FTS_SEARCH_SQL = branchSearchSql(true)
const BRANCH_SHORT_SEARCH_SQL = branchSearchSql(false)

/** Enough phrases to narrow the recall; the exact check reads every term. */
const MAX_FTS_PHRASES = 8

const BRANCH_WINDOW_SQL = `with recursive
${BRANCH_CTE},
target as (
  select step from ordered where id = ?3
),
windowed as (
  select o.id, o.step, o.turn, o.text, o.note, o.prose
  from ordered o
  join target t on o.step between t.step - ?5 and t.step + ?4
)
select w.id, w.turn, w.text, case when trim(w.note, ${SPACE}) = '' then null else w.note end as note, w.prose,
  json_extract(n.json, '$.pre.narrative') as before_told, json_extract(n.json, '$.facts') as facts,
  (select json_group_array(x.value) from json_each(n.json, '$.amendments') a, json_each(a.value, '$.narrative') x
    where json_extract(a.value, '$.kind') = 'act') as after_told
from windowed w
join node n on n.story = ?1 and n.id = w.id
order by w.step desc`

type SearchRow = {
  id: number
  turn: number
  kind: "input" | "note" | "reply" | "told"
  snippet: string
}

type WindowRow = {
  id: number
  turn: number
  text: string
  note: string | null
  prose: string
  before_told: string | null
  facts: string | null
  after_told: string
}

export const createSqliteContextPort = (db: Database, storyId: StoryId): StoryContextPort => ({
  readNoteBodies: (hashes) => readNoteBodies(db, storyId, hashes),

  searchHistory: ({ anchorNodeId, query, limit, cursor, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, hits: [], truncated: false }
    const offset = decodeEvidenceCursor(cursor, anchorNodeId)
    const terms = searchTerms(query)
    if (!terms.length) return { anchorNodeId, hits: [], truncated: false }

    const cappedLimit = clampLimit(limit)
    const cappedBytes = clampMaxBytes(maxBytes)
    const phrases = terms.flatMap((t) => ftsRecallPhrase(t) ?? []).slice(0, MAX_FTS_PHRASES)
    // Fetch limit + 1 bounded SQL snippets so pagination never hauls the whole branch across /__db.
    const params = [storyId, anchorNodeId, JSON.stringify(terms), cappedLimit + 1, offset] as const
    const rows = (
      phrases.length
        ? db.query(BRANCH_FTS_SEARCH_SQL).all(...params, phrases.join(" AND "))
        : db.query(BRANCH_SHORT_SEARCH_SQL).all(...params)
    ) as SearchRow[]

    const hasMoreSql = rows.length > cappedLimit
    const pageRows = hasMoreSql ? rows.slice(0, cappedLimit) : rows
    const hits: HistorySearchHit[] = pageRows.map((r) => ({
      nodeId: NodeId.make(Number(r.id)),
      turn: Number(r.turn),
      kind: r.kind,
      snippet: r.snippet ?? "",
    }))

    const packed = packSearchHits(anchorNodeId, hits, 0, cappedLimit, cappedBytes)
    const totalConsumed = offset + packed.hits.length
    const hasMore = hasMoreSql || packed.hits.length < hits.length
    return {
      anchorNodeId,
      hits: packed.hits,
      ...(hasMore && { nextCursor: encodeEvidenceCursor(anchorNodeId, totalConsumed) }),
      truncated: packed.truncated || hasMore,
    }
  },

  readHistoryWindow: ({ anchorNodeId, aroundNodeId, before, after, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, aroundNodeId, turns: [], truncated: false }
    const beforeCount = clampRadius(before)
    const afterCount = clampRadius(after)

    const rows = db
      .query(BRANCH_WINDOW_SQL)
      .all(storyId, anchorNodeId, aroundNodeId, beforeCount, afterCount) as WindowRow[]

    const slice: HistoryWindowTurn[] = rows.map((r) => {
      const told = toldLines({
        before: r.before_told ? (JSON.parse(r.before_told) as string[]) : [],
        ...(r.facts !== null && { facts: r.facts }),
        after: JSON.parse(r.after_told) as string[],
        prose: r.prose ?? "",
      })
      return {
        nodeId: NodeId.make(Number(r.id)),
        turn: Number(r.turn),
        input: r.text ?? "",
        ...(r.note !== null && r.note !== undefined && { note: String(r.note) }),
        ...(told.length && { told }),
        prose: r.prose ?? "",
      }
    })

    return packWindowTurns(anchorNodeId, aroundNodeId, slice, clampMaxBytes(maxBytes))
  },
})

const RECOMPUTE_STORY_SUMMARY_SQL = `with recursive
line(story, id, parent, is_turn) as (
  select s.id, n.id, n.parent, coalesce(nt.is_turn, 0)
  from story s
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  where s.id = ?1
  union all
  select l.story, n.id, n.parent, coalesce(nt.is_turn, 0)
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
),
turns_calc as (
  select story, count(*) as turns, max(id) as last_id
  from line
  where is_turn = 1
  group by story
)
update story set
  turns = coalesce((select t.turns from turns_calc t where t.story = story.id), 0),
  last_input = (select json_extract(n.json, '$.input') from turns_calc t join node n on n.story = story.id and n.id = t.last_id where t.story = story.id)
where id = ?1`

/** v25 (#331 Wave 4 / #332 Stage A): strip removed `memory:` resources from persisted node deliveries & invocations,
 *  and resync `node_text.is_turn` + `story.{turns, last_input}` for affected stories in one batch. */
export const migrateStripMemoryResources = (db: Database): void => {
  db.exec(`
    create temp table memory_cleanup as select story, id, json from node where
      exists (select 1 from json_each(node.json, '$.deliveries') d where
        case when d.type = 'object' then json_extract(d.value, '$.source') = 'memory'
          or substr(json_extract(d.value, '$.resourceId'), 1, 7) = 'memory:' else 0 end)
      or exists (select 1 from json_each(node.json, '$.input.invoke') i where i.type = 'text' and substr(i.value, 1, 7) = 'memory:');
    update node set json = json_set(json, '$.deliveries', json(coalesce((
      select json_group_array(case when d.type in ('object', 'array') then json(d.value)
        when d.type = 'true' then json('true') when d.type = 'false' then json('false') else d.value end)
      from json_each(node.json, '$.deliveries') d where
        case when d.type = 'object' then coalesce(json_extract(d.value, '$.source'), '') != 'memory'
          and substr(coalesce(json_extract(d.value, '$.resourceId'), ''), 1, 7) != 'memory:' else 1 end
    ), '[]'))) where (story, id) in (select story, id from memory_cleanup) and json_type(json, '$.deliveries') = 'array';
    update node set json = json_set(json, '$.input.invoke', json(coalesce((
      select json_group_array(case when i.type in ('object', 'array') then json(i.value)
        when i.type = 'true' then json('true') when i.type = 'false' then json('false') else i.value end)
      from json_each(node.json, '$.input.invoke') i where i.type != 'text' or substr(i.value, 1, 7) != 'memory:'
    ), '[]'))) where (story, id) in (select story, id from memory_cleanup) and json_type(json, '$.input.invoke') = 'array';
    update node set json = json_remove(json, '$.input.invoke')
      where (story, id) in (select story, id from memory_cleanup) and json_array_length(json, '$.input.invoke') = 0;
    insert into node_text (story, node, text, note, prose, is_turn)
      select n.story, n.id, coalesce(json_extract(n.json, '$.input.text'), ''), coalesce(json_extract(n.json, '$.input.note'), ''),
        coalesce((select group_concat(json_extract(p.value, '$.text'), '') from json_each(n.json, '$.reply') p where json_extract(p.value, '$.type') = 'text'), ''),
        case when coalesce(json_extract(n.json, '$.input.text'), '') != '' or json_type(n.json, '$.input.note') not in ('null')
          or coalesce(json_array_length(n.json, '$.input.invoke'), 0) > 0 then 1 else 0 end
      from node n join memory_cleanup m on m.story = n.story and m.id = n.id where true
      on conflict (story, node) do update set text = excluded.text, note = excluded.note, prose = excluded.prose, is_turn = excluded.is_turn;
    ${RECOMPUTE_STORY_SUMMARY_SQL.replace("where s.id = ?1", "where s.id in (select story from memory_cleanup)").replace("where id = ?1", "where id in (select story from memory_cleanup)")};
    drop table memory_cleanup;
  `)
}
