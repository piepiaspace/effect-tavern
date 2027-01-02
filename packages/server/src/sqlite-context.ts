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
import { namedBodies } from "./sqlite-refs.ts"
import { ftsRecallPhrase, SPACE } from "./sqlite-search.ts"

/** `ordered`: the anchor (?2) and its ancestors in story ?1 with their turn number; `step` counts back from the
 *  anchor. Prose columns are deferred until after window slicing or FTS/filter narrowing so the window sort only
 *  carries narrow integer keys. */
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
    sum(coalesce(nt.is_turn, 0)) over (order by a.step desc rows between unbounded preceding and current row) as turn
  from ancestors a
  left join node_text nt on nt.story = ?1 and nt.node = a.id
)`

/** A node's line and note read as runtime history.ts `historyOf` reads them: only where it was narrated (its prose not
 *  blank), never the intent of a turn that failed or was never narrated. */
const STORY_TEXT = (alias: string) =>
  `case when trim(coalesce(${alias}.prose, ''), ${SPACE}) = '' then '' else coalesce(${alias}.text, '') end`
const STORY_NOTE = (alias: string) =>
  `case when trim(coalesce(${alias}.prose, ''), ${SPACE}) = '' then '' else coalesce(${alias}.note, '') end`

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
  where nt.story = ?1 and node_fts match ?9
),
`
    : ""
}candidates as (
  select o.id, o.step, o.turn
  from ordered o
  where o.id >= ?6
    and o.id not in (select value from json_each(?7))${fts ? "\n    and o.id in (select id from fts_hits)" : ""}
),
hydrated as (
  select
    c.id,
    c.step,
    c.turn,
    ${STORY_TEXT("nt")} as text,
    ${STORY_NOTE("nt")} as note,
    coalesce(nt.prose, '') as prose,
    coalesce(nt.told, '') as told
  from candidates c
  left join node_text nt on nt.story = ?1 and nt.node = c.id
),
page as materialized (
  select h.*
  from hydrated h
  where not exists (
    select 1 from json_each(?3) t
    where instr(lower(h.text), t.value) = 0
      and (?8 = 1 or instr(lower(h.note), t.value) = 0)
      and instr(lower(h.prose), t.value) = 0
      and instr(lower(h.told), t.value) = 0
  )
  order by h.step
  limit ?4 offset ?5
),
kinds as (
  select p.*, case
    when ${holdsAll("p.text")} then 'input'
    when ?8 = 0 and ${holdsAll("p.note")} then 'note'
    when ${holdsAll("p.prose")} then 'reply'
    when ${holdsAll("p.told")} then 'told'
    when ${holdsAny("p.text")} then 'input'
    when ?8 = 0 and ${holdsAny("p.note")} then 'note'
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
  select step from ordered where id = ?3 and id >= ?6
),
windowed as materialized (
  select o.id, o.step, o.turn
  from ordered o
  join target t on o.step between t.step - ?5 and t.step + ?4
  where o.id >= ?6
)
select w.id, w.turn,
  ${STORY_TEXT("nt")} as text,
  case when trim(coalesce(nt.prose, ''), ${SPACE}) = '' or trim(coalesce(nt.note, ''), ${SPACE}) = '' then null else nt.note end as note,
  coalesce(nt.prose, '') as prose,
  json_extract(n.json, '$.pre.narrative') as before_told, json_extract(n.json, '$.facts') as facts,
  (select json_group_array(x.value) from json_each(n.json, '$.amendments') a, json_each(a.value, '$.narrative') x
    where json_extract(a.value, '$.kind') = 'act') as after_told
from windowed w
cross join node n on n.story = ?1 and n.id = w.id
left join node_text nt on nt.story = ?1 and nt.node = w.id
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
  readNoteBodies: (hashes) => namedBodies(db, "story", storyId, hashes),

  searchHistory: ({
    anchorNodeId,
    fromNodeId = 0,
    excludeNodeIds = [],
    excludePlayerNotes,
    query,
    limit,
    cursor,
    maxBytes,
  }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, hits: [], truncated: false }
    const offset = decodeEvidenceCursor(cursor, anchorNodeId)
    const terms = searchTerms(query)
    if (!terms.length) return { anchorNodeId, hits: [], truncated: false }

    const cappedLimit = clampLimit(limit)
    const cappedBytes = clampMaxBytes(maxBytes)
    const phrases = terms.flatMap((t) => ftsRecallPhrase(t) ?? []).slice(0, MAX_FTS_PHRASES)
    // Fetch limit + 1 bounded SQL snippets so pagination never hauls the whole branch across /__db.
    const params = [
      storyId,
      anchorNodeId,
      JSON.stringify(terms),
      cappedLimit + 1,
      offset,
      fromNodeId,
      JSON.stringify(excludeNodeIds),
      excludePlayerNotes ? 1 : 0,
    ] as const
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

  readHistoryWindow: ({ anchorNodeId, fromNodeId = 0, aroundNodeId, before, after, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, aroundNodeId, turns: [], truncated: false }
    const beforeCount = clampRadius(before)
    const afterCount = clampRadius(after)

    const rows = db
      .query(BRANCH_WINDOW_SQL)
      .all(storyId, anchorNodeId, aroundNodeId, beforeCount, afterCount, fromNodeId) as WindowRow[]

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
