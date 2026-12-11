// SQLite StoryEvidencePort adapter reusing `node_text` + `node_fts` (single-query pushdown, /__db compatible).
import {
  clampLimit,
  clampMaxBytes,
  clampRadius,
  decodeEvidenceCursor,
  encodeEvidenceCursor,
  foldAscii,
  packSearchHits,
  packWindowTurns,
  type HistorySearchHit,
  type HistoryWindowTurn,
  type StoryEvidencePort,
} from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import { run, type Step } from "./sqlite-batch.ts"
import { ftsRecallPhrase, upsertNodeTextStep } from "./sqlite-search.ts"

const MATCH_EXPR = "(instr(lower(nt.text), ?1) > 0 or instr(lower(nt.note), ?1) > 0 or instr(lower(nt.prose), ?1) > 0)"

/** Slice a bounded snippet window inside SQLite so full prose never crosses the MyGo `/__db` sync bridge. */
const SNIPPET_SELECT = `
  case
    when instr(lower(o.text), ?1) > 0 then 'input'
    when instr(lower(o.note), ?1) > 0 then 'note'
    else 'reply'
  end as kind,
  case
    when instr(lower(o.text), ?1) > 0 then
      (case when instr(lower(o.text), ?1) > 41 then '…' else '' end) ||
      substr(o.text, max(1, instr(lower(o.text), ?1) - 40), length(?1) + 160) ||
      (case when instr(lower(o.text), ?1) + length(?1) + 119 < length(o.text) then '…' else '' end)
    when instr(lower(o.note), ?1) > 0 then
      (case when instr(lower(o.note), ?1) > 41 then '…' else '' end) ||
      substr(o.note, max(1, instr(lower(o.note), ?1) - 40), length(?1) + 160) ||
      (case when instr(lower(o.note), ?1) + length(?1) + 119 < length(o.note) then '…' else '' end)
    else
      (case when instr(lower(o.prose), ?1) > 41 then '…' else '' end) ||
      substr(o.prose, max(1, instr(lower(o.prose), ?1) - 40), length(?1) + 160) ||
      (case when instr(lower(o.prose), ?1) + length(?1) + 119 < length(o.prose) then '…' else '' end)
  end as snippet`

const BRANCH_FTS_SEARCH_SQL = `with recursive
ancestors(id, parent, step) as (
  select n.id, n.parent, 0
  from node n
  where n.story = ?2 and n.id = ?3
  union all
  select n.id, n.parent, a.step + 1
  from ancestors a
  join node n on n.story = ?2 and n.id = a.parent
),
ordered as (
  select
    a.id,
    a.step,
    coalesce(nt.text, '') as text,
    coalesce(nt.note, '') as note,
    coalesce(nt.prose, '') as prose,
    sum(coalesce(nt.is_turn, 0)) over (order by a.step desc rows between unbounded preceding and current row) as turn
  from ancestors a
  left join node_text nt on nt.story = ?2 and nt.node = a.id
),
fts_hits as materialized (
  select nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  where nt.story = ?2
    and node_fts match ?4
    and ${MATCH_EXPR}
)
select o.id, o.turn, ${SNIPPET_SELECT}
from ordered o
join fts_hits h on h.id = o.id
order by o.step asc
limit ?5 offset ?6`

const BRANCH_SHORT_SEARCH_SQL = `with recursive
ancestors(id, parent, step) as (
  select n.id, n.parent, 0
  from node n
  where n.story = ?2 and n.id = ?3
  union all
  select n.id, n.parent, a.step + 1
  from ancestors a
  join node n on n.story = ?2 and n.id = a.parent
),
ordered as (
  select
    a.id,
    a.step,
    coalesce(nt.text, '') as text,
    coalesce(nt.note, '') as note,
    coalesce(nt.prose, '') as prose,
    sum(coalesce(nt.is_turn, 0)) over (order by a.step desc rows between unbounded preceding and current row) as turn
  from ancestors a
  left join node_text nt on nt.story = ?2 and nt.node = a.id
)
select o.id, o.turn, ${SNIPPET_SELECT}
from ordered o
where instr(lower(o.text), ?1) > 0 or instr(lower(o.note), ?1) > 0 or instr(lower(o.prose), ?1) > 0
order by o.step asc
limit ?4 offset ?5`

const BRANCH_WINDOW_SQL = `with recursive
ancestors(id, parent, step) as (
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
    row_number() over (order by a.step desc) - 1 as pos,
    coalesce(nt.text, '') as text,
    coalesce(nt.prose, '') as prose,
    sum(coalesce(nt.is_turn, 0)) over (order by a.step desc rows between unbounded preceding and current row) as turn
  from ancestors a
  left join node_text nt on nt.story = ?1 and nt.node = a.id
),
target as (
  select pos from ordered where id = ?3
),
windowed as (
  select o.id, o.pos, o.turn, o.text, o.prose
  from ordered o
  join target t on o.pos between t.pos - ?4 and t.pos + ?5
)
select w.id, w.turn, w.text, json_extract(n.json, '$.input.note') as note, w.prose
from windowed w
join node n on n.story = ?1 and n.id = w.id
order by w.pos asc`

type SearchRow = {
  id: number
  turn: number
  kind: "input" | "note" | "reply"
  snippet: string
}

type WindowRow = {
  id: number
  turn: number
  text: string
  note: string | null
  prose: string
}

export const createSqliteEvidencePort = (db: Database, storyId: StoryId): StoryEvidencePort => ({
  searchHistory: ({ anchorNodeId, query, limit, cursor, maxBytes }) => {
    if (anchorNodeId === null) return { anchorNodeId: null, hits: [], truncated: false }
    const offset = decodeEvidenceCursor(cursor, anchorNodeId)
    const needle = foldAscii(query.trim())
    if (!needle) return { anchorNodeId, hits: [], truncated: false }

    const cappedLimit = clampLimit(limit)
    const cappedBytes = clampMaxBytes(maxBytes)
    const phrase = ftsRecallPhrase(needle)
    // Fetch limit + 1 bounded SQL snippets so pagination never hauls the whole branch across /__db.
    const rows = (
      phrase !== null
        ? db.query(BRANCH_FTS_SEARCH_SQL).all(needle, storyId, anchorNodeId, phrase, cappedLimit + 1, offset)
        : db.query(BRANCH_SHORT_SEARCH_SQL).all(needle, storyId, anchorNodeId, cappedLimit + 1, offset)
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

    const slice: HistoryWindowTurn[] = rows.map((r) => ({
      nodeId: NodeId.make(Number(r.id)),
      turn: Number(r.turn),
      input: r.text ?? "",
      ...(r.note !== null && r.note !== undefined && { note: String(r.note) }),
      prose: r.prose ?? "",
    }))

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
  const rows = db
    .query<{ story: number; id: number; json: string }, []>(
      `select story, id, json from node where json like '%"memory:%' or json like '%"source":"memory"%'`,
    )
    .all()
  if (!rows.length) return
  const steps: Step[] = []
  const invokeChangedStories = new Set<number>()
  for (const r of rows) {
    const node = JSON.parse(r.json) as Record<string, unknown>
    let changed = false
    let invokeChanged = false
    if (Array.isArray(node["deliveries"])) {
      const next = node["deliveries"].filter((d) => {
        if (!d || typeof d !== "object") return true
        const rec = d as { source?: unknown; resourceId?: unknown }
        return rec.source !== "memory" && !(typeof rec.resourceId === "string" && rec.resourceId.startsWith("memory:"))
      })
      if (next.length !== node["deliveries"].length) {
        node["deliveries"] = next
        changed = true
      }
    }
    const input = node["input"]
    if (input && typeof input === "object" && Array.isArray((input as { invoke?: unknown }).invoke)) {
      const invoke = (input as { invoke: unknown[] }).invoke
      const next = invoke.filter((id) => !(typeof id === "string" && id.startsWith("memory:")))
      if (next.length !== invoke.length) {
        ;(input as { invoke?: unknown[] }).invoke = next.length ? next : undefined
        changed = true
        invokeChanged = true
      }
    }
    if (changed) {
      steps.push(run("update node set json = ? where story = ? and id = ?", JSON.stringify(node), r.story, r.id))
      if (invokeChanged) {
        steps.push(upsertNodeTextStep(StoryId.make(r.story), r.id, node))
        invokeChangedStories.add(r.story)
      }
    }
  }
  for (const story of invokeChangedStories) {
    steps.push(run(RECOMPUTE_STORY_SUMMARY_SQL, story))
  }
  // Caller (`sqlite.ts` `upgrade`) already wraps this step in a single `begin immediate ... commit` transaction.
  for (const step of steps) db.query(step.sql).run(...(step.params ?? []))
}
