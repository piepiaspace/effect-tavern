// SQLite StoryEvidencePort adapter reusing `node_text` + `node_fts` (single-query per call, /__db compatible).
import {
  clampLimit,
  clampMaxBytes,
  clampRadius,
  decodeEvidenceCursor,
  extractSnippet,
  foldAscii,
  packSearchHits,
  packWindowTurns,
  type HistorySearchHit,
  type HistoryWindowTurn,
  type StoryEvidencePort,
} from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { NodeId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import { ftsRecallPhrase } from "./sqlite-search.ts"

const MATCH_EXPR = "(instr(lower(nt.text), ?1) > 0 or instr(lower(nt.note), ?1) > 0 or instr(lower(nt.prose), ?1) > 0)"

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
select
  o.id,
  o.turn,
  case
    when instr(lower(o.text), ?1) > 0 then 'input'
    when instr(lower(o.note), ?1) > 0 then 'note'
    else 'reply'
  end as kind,
  case
    when instr(lower(o.text), ?1) > 0 then o.text
    when instr(lower(o.note), ?1) > 0 then o.note
    else o.prose
  end as field
from ordered o
join fts_hits h on h.id = o.id
order by o.step asc`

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
select
  o.id,
  o.turn,
  case
    when instr(lower(o.text), ?1) > 0 then 'input'
    when instr(lower(o.note), ?1) > 0 then 'note'
    else 'reply'
  end as kind,
  case
    when instr(lower(o.text), ?1) > 0 then o.text
    when instr(lower(o.note), ?1) > 0 then o.note
    else o.prose
  end as field
from ordered o
where instr(lower(o.text), ?1) > 0 or instr(lower(o.note), ?1) > 0 or instr(lower(o.prose), ?1) > 0
order by o.step asc`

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
    nt.note as raw_note,
    json_extract(n.json, '$.input.note') as json_note,
    coalesce(nt.prose, '') as prose,
    sum(coalesce(nt.is_turn, 0)) over (order by a.step desc rows between unbounded preceding and current row) as turn
  from ancestors a
  join node n on n.story = ?1 and n.id = a.id
  left join node_text nt on nt.story = ?1 and nt.node = a.id
),
target as (
  select pos from ordered where id = ?3
)
select o.id, o.turn, o.text, o.json_note as note, o.prose
from ordered o
join target t on o.pos between t.pos - ?4 and t.pos + ?5
order by o.pos asc`

type SearchRow = {
  id: number
  turn: number
  kind: "input" | "note" | "reply"
  field: string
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

    const phrase = ftsRecallPhrase(needle)
    const rows = (
      phrase !== null
        ? db.query(BRANCH_FTS_SEARCH_SQL).all(needle, storyId, anchorNodeId, phrase)
        : db.query(BRANCH_SHORT_SEARCH_SQL).all(needle, storyId, anchorNodeId)
    ) as SearchRow[]

    const allHits: HistorySearchHit[] = rows.map((r) => ({
      nodeId: NodeId.make(Number(r.id)),
      turn: Number(r.turn),
      kind: r.kind,
      snippet: extractSnippet(r.field ?? "", needle),
    }))

    return packSearchHits(anchorNodeId, allHits, offset, clampLimit(limit), clampMaxBytes(maxBytes))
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

/** v25 (#331 Wave 4 / #332 Stage A): strip removed `memory:` resources from persisted node deliveries and invocations. */
export const migrateStripMemoryResources = (db: Database): void => {
  const rows = db
    .query<{ story: number; id: number; json: string }, []>(
      `select story, id, json from node where json like '%"memory:%' or json like '%"source":"memory"%'`,
    )
    .all()
  if (!rows.length) return
  const update = db.query("update node set json = ? where story = ? and id = ?")
  for (const r of rows) {
    const node = JSON.parse(r.json) as Record<string, unknown>
    let changed = false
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
      }
    }
    if (changed) update.run(JSON.stringify(node), r.story, r.id)
  }
}
