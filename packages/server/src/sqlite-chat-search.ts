// SQLite ConversationPort adapter (`conversation.search`, `conversation.read`): single-statement queries reusing
// `node_text` + `node_fts` (/__db compatible). Strictly restricts reads to `kind = 'chat'` conversations and their
// active ancestor chains (never stories, never abandoned retry/edit sibling branches, never private reasoning or raw
// tool JSON). Visibility and active-branch filtering always run before sorting and LIMIT.
import type {
  ConversationPort,
  ConversationReadRaw,
  ConversationSearchHitRaw,
  ConversationTurnRaw,
} from "@effect-tavern/runtime/src/catalog/op.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { searchTerms } from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import { Effect } from "effect"
import { ftsRecallPhrase, SPACE } from "./sqlite-search.ts"

const MAX_FTS_PHRASES = 8
/** Cap per-field transfer across MyGo `/__db` just above the 12 KiB output budget; runtime packs exact UTF-8 JSON bytes. */
const SQL_FIELD_CHAR_CAP = 13_000
/** Tighter per-field transfer cap for neighbor turns in a read window to avoid hauling MB across `/__db`. */
const SQL_NEIGHBOR_CHAR_CAP = 3_500

const USER_TEXT = (alias: string) =>
  `case when trim(coalesce(${alias}.note, ''), ${SPACE}) = '' then coalesce(${alias}.text, '') when trim(coalesce(${alias}.text, ''), ${SPACE}) = '' then coalesce(${alias}.note, '') else ${alias}.text || char(10) || ${alias}.note end`

const holdsAll = (field: string, termsParam: string) =>
  `not exists (select 1 from json_each(${termsParam}) t where instr(lower(${field}), t.value) = 0)`
const holdsAny = (field: string, termsParam: string) =>
  `exists (select 1 from json_each(${termsParam}) t where instr(lower(${field}), t.value) > 0)`

const snippetProjection = (termsParam: string, orderBy: string) => `roles as (
  select p.*, case
    when ${holdsAll("p.user_text", termsParam)} then 'user'
    when ${holdsAll("p.prose", termsParam)} then 'assistant'
    when ${holdsAny("p.user_text", termsParam)} then 'user'
    else 'assistant'
  end as role
  from page p
),
fields as (
  select story, title, updated, id, step, turn, role,
    case role when 'user' then user_text else prose end as field
  from roles
),
terms as (
  select f.*, (
    select t.value from json_each(${termsParam}) t where instr(lower(f.field), t.value) > 0 order by t.key limit 1
  ) as term
  from fields f
),
located as (
  select *, instr(lower(field), term) as at from terms
)
select story, title, id, turn, role,
  (case when at > 41 then '…' else '' end) ||
  substr(field, max(1, at - 40), length(term) + min(40, at - 1) + 120) ||
  (case when at + length(term) + 119 < length(field) then '…' else '' end) as snippet
from located
order by ${orderBy}`

const branchSearchSql = (fts: boolean) => `with recursive
seed as (
  select s.id as story, s.title, s.updated, coalesce(?2, s.head) as anchor
  from story s
  where s.id = ?1 and s.kind = 'chat' and coalesce(?2, s.head) is not null
),
ancestors(id, parent, step) as (
  select n.id, n.parent, 0
  from seed sd
  join node n on n.story = sd.story and n.id = sd.anchor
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
),
${
  fts
    ? `fts_hits as materialized (
  select nt.node as id
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  where nt.story = ?1 and node_fts match ?5
),
`
    : ""
}candidates as (
  select o.id, o.step, o.turn
  from ordered o${fts ? "\n  where o.id in (select id from fts_hits)" : ""}
),
hydrated as (
  select
    sd.story,
    sd.title,
    sd.updated,
    c.id,
    c.step,
    c.turn,
    ${USER_TEXT("nt")} as user_text,
    coalesce(nt.prose, '') as prose
  from candidates c
  join seed sd
  left join node_text nt on nt.story = sd.story and nt.node = c.id
),
page as materialized (
  select h.*
  from hydrated h
  where not exists (
    select 1 from json_each(?3) t
    where instr(lower(h.user_text), t.value) = 0
      and instr(lower(h.prose), t.value) = 0
  )
  order by h.step asc
  limit ?4
),
${snippetProjection("?3", "step asc")}`

const workspaceFtsSearchSql = (exclude: boolean) => `with recursive
fts_hits as materialized (
  select
    nt.story,
    nt.node as id,
    ${USER_TEXT("nt")} as user_text,
    coalesce(nt.prose, '') as prose
  from node_fts
  join node_text nt on nt.id = node_fts.rowid
  join story s on s.id = nt.story
  where node_fts match ?3
    and s.kind = 'chat'
    and s.head is not null${exclude ? "\n    and s.id != ?4" : ""}
    and not exists (
      select 1 from json_each(?1) t
      where instr(lower(${USER_TEXT("nt")}), t.value) = 0
        and instr(lower(coalesce(nt.prose, '')), t.value) = 0
    )
),
candidate_stories as (
  select distinct story from fts_hits
),
line(story, title, updated, id, parent, step, turn, is_turn) as (
  select s.id, s.title, s.updated, n.id, n.parent, 0, s.turns, coalesce(nt.is_turn, 0)
  from candidate_stories cs
  join story s on s.id = cs.story
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  union all
  select l.story, l.title, l.updated, n.id, n.parent, l.step + 1, l.turn - l.is_turn, coalesce(nt.is_turn, 0)
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
),
page as materialized (
  select l.story, l.title, l.updated, h.id, l.step, l.turn, h.user_text, h.prose
  from fts_hits h
  join line l on l.story = h.story and l.id = h.id
  order by l.updated desc, l.story desc, l.step asc
  limit ?2
),
${snippetProjection("?1", "updated desc, story desc, step asc")}`

const workspaceShortSearchSql = (exclude: boolean) => `with recursive
line(story, title, updated, id, parent, step, turn, is_turn, user_text, prose) as (
  select s.id, s.title, s.updated, n.id, n.parent, 0, s.turns, coalesce(nt.is_turn, 0),
    ${USER_TEXT("nt")}, coalesce(nt.prose, '')
  from story s
  join node n on n.story = s.id and n.id = s.head
  left join node_text nt on nt.story = n.story and nt.node = n.id
  where s.kind = 'chat' and s.head is not null${exclude ? " and s.id != ?3" : ""}
  union all
  select l.story, l.title, l.updated, n.id, n.parent, l.step + 1, l.turn - l.is_turn, coalesce(nt.is_turn, 0),
    ${USER_TEXT("nt")}, coalesce(nt.prose, '')
  from line l
  join node n on n.story = l.story and n.id = l.parent
  left join node_text nt on nt.story = n.story and nt.node = n.id
),
page as materialized (
  select l.story, l.title, l.updated, l.id, l.step, l.turn, l.user_text, l.prose
  from line l
  where not exists (
    select 1 from json_each(?1) t
    where instr(lower(l.user_text), t.value) = 0
      and instr(lower(l.prose), t.value) = 0
  )
  order by l.updated desc, l.story desc, l.step asc
  limit ?2
),
${snippetProjection("?1", "updated desc, story desc, step asc")}`

const READ_WINDOW_SQL = `with recursive
seed as (
  select s.id as story, s.title, coalesce(?2, s.head) as anchor
  from story s
  where s.id = ?1 and s.kind = 'chat' and coalesce(?2, s.head) is not null
),
ancestors(id, parent, step) as (
  select n.id, n.parent, 0
  from seed sd
  join node n on n.story = sd.story and n.id = sd.anchor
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
),
target as (
  select step from ordered where id = ?3
),
windowed as materialized (
  select o.id, o.step, o.turn
  from ordered o
  join target t on o.step between t.step - ?5 and t.step + ?4
),
hydrated as (
  select
    sd.title,
    w.id,
    w.step,
    w.turn,
    ${USER_TEXT("nt")} as user_text,
    coalesce(nt.prose, '') as prose
  from windowed w
  cross join seed sd
  left join node_text nt on nt.story = sd.story and nt.node = w.id
)
select
  h.title,
  h.id,
  h.turn,
  substr(h.user_text, case when h.id = ?3 then ?6 + 1 else 1 end, case when h.id = ?3 then ${SQL_FIELD_CHAR_CAP} else ${SQL_NEIGHBOR_CHAR_CAP} end) as user_text,
  length(h.user_text) > (case when h.id = ?3 then ?6 + ${SQL_FIELD_CHAR_CAP} else ${SQL_NEIGHBOR_CHAR_CAP} end) as user_cut,
  substr(h.prose, case when h.id = ?3 then ?6 + 1 else 1 end, case when h.id = ?3 then ${SQL_FIELD_CHAR_CAP} else ${SQL_NEIGHBOR_CHAR_CAP} end) as prose,
  length(h.prose) > (case when h.id = ?3 then ?6 + ${SQL_FIELD_CHAR_CAP} else ${SQL_NEIGHBOR_CHAR_CAP} end) as prose_cut,
  case when instr(n.json, '"inputs"') > 0 then n.json else null end as node_json
from hydrated h
cross join node n on n.story = ?1 and n.id = h.id
order by h.step desc`

const BRANCH_FTS_SQL = branchSearchSql(true)
const BRANCH_SHORT_SQL = branchSearchSql(false)
const WORKSPACE_FTS_ALL_SQL = workspaceFtsSearchSql(false)
const WORKSPACE_FTS_EXCL_SQL = workspaceFtsSearchSql(true)
const WORKSPACE_SHORT_ALL_SQL = workspaceShortSearchSql(false)
const WORKSPACE_SHORT_EXCL_SQL = workspaceShortSearchSql(true)

const CHAT_META_SQL = "select id, head from story where id = ?1 and kind = 'chat'"

interface SearchRow {
  story: number
  title: string | null
  id: number
  turn: number
  role: "user" | "assistant"
  snippet: string
}

interface ReadRow {
  title: string | null
  id: number
  turn: number
  user_text: string
  user_cut: number
  prose: string
  prose_cut: number
  node_json: string | null
}

/** Reconstruct real chronological visible segments (opening user -> step 0 assistant -> steer/followUp -> step k
 *  assistant) when a turn has interleaved mid-run user inputs. Never includes reasoning, tool JSON, or attachments. */
const interleavedMessages = (rawJson: string | null): { role: "user" | "assistant"; text: string }[] | undefined => {
  if (!rawJson) return undefined
  let turn: ChatTurn
  try {
    turn = JSON.parse(rawJson) as ChatTurn
  } catch {
    return undefined
  }
  if (!turn.steps?.some((s) => s.inputs?.length)) return undefined
  const out: { role: "user" | "assistant"; text: string }[] = []
  const push = (role: "user" | "assistant", raw: string | undefined) => {
    const text = raw?.trim()
    if (text) out.push({ role, text })
  }
  push("user", turn.input?.text)
  for (const step of turn.steps) {
    for (const inp of step.inputs ?? []) push("user", inp.input?.text)
    const reply = (step.parts ?? [])
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("")
    push("assistant", reply)
  }
  return out.length ? out : undefined
}

const toHit = (r: SearchRow): ConversationSearchHitRaw => ({
  conversation: StoryId.make(Number(r.story)),
  title: r.title ?? null,
  node: NodeId.make(Number(r.id)),
  turn: Number(r.turn),
  role: r.role,
  snippet: r.snippet ?? "",
})

export const createSqliteConversationPort = (db: Database): ConversationPort => ({
  search: ({ query, scope, limit }) =>
    Effect.sync(() => {
      const terms = searchTerms(query)
      const phrases = terms.flatMap((t) => ftsRecallPhrase(t) ?? []).slice(0, MAX_FTS_PHRASES)
      const termsJson = JSON.stringify(terms)
      const ftsQuery = phrases.join(" AND ")

      if (scope.kind === "conversation" || scope.kind === "branch") {
        const explicitAnchor = scope.kind === "branch" ? scope.anchor : null
        if (scope.kind === "branch" && explicitAnchor === null) {
          const meta = db.query(CHAT_META_SQL).get(scope.conversation) as { id: number } | null
          return meta ? { hits: [], hasMore: false } : undefined
        }
        if (!terms.length) {
          const meta = db.query(CHAT_META_SQL).get(scope.conversation) as { id: number } | null
          return meta ? { hits: [], hasMore: false } : undefined
        }
        const rows = (
          phrases.length
            ? db.query(BRANCH_FTS_SQL).all(scope.conversation, explicitAnchor, termsJson, limit + 1, ftsQuery)
            : db.query(BRANCH_SHORT_SQL).all(scope.conversation, explicitAnchor, termsJson, limit + 1)
        ) as SearchRow[]
        if (!rows.length) {
          const meta = db.query(CHAT_META_SQL).get(scope.conversation) as { id: number } | null
          if (!meta) return undefined
        }
        const hasMore = rows.length > limit
        return { hits: (hasMore ? rows.slice(0, limit) : rows).map(toHit), hasMore }
      }

      if (!terms.length) return { hits: [], hasMore: false }
      const rows = (
        phrases.length
          ? scope.exclude !== undefined
            ? db.query(WORKSPACE_FTS_EXCL_SQL).all(termsJson, limit + 1, ftsQuery, scope.exclude)
            : db.query(WORKSPACE_FTS_ALL_SQL).all(termsJson, limit + 1, ftsQuery)
          : scope.exclude !== undefined
            ? db.query(WORKSPACE_SHORT_EXCL_SQL).all(termsJson, limit + 1, scope.exclude)
            : db.query(WORKSPACE_SHORT_ALL_SQL).all(termsJson, limit + 1)
      ) as SearchRow[]
      const hasMore = rows.length > limit
      return { hits: (hasMore ? rows.slice(0, limit) : rows).map(toHit), hasMore }
    }),

  read: ({ conversation, anchor, around, before, after, offset = 0 }) =>
    Effect.sync((): ConversationReadRaw | undefined => {
      if (anchor === null) return undefined
      const explicitAnchor = anchor === "head" ? null : anchor
      const charOffset = Math.max(0, Math.floor(offset))
      const rows = db
        .query(READ_WINDOW_SQL)
        .all(conversation, explicitAnchor, around, before, after, charOffset) as ReadRow[]
      if (!rows.length) return undefined
      let anyCut = false
      const turns: ConversationTurnRaw[] = rows.map((r) => {
        const cut = Boolean(r.user_cut || r.prose_cut)
        if (cut) anyCut = true
        // read on past a cut, a turn is the rest of its two fields: whole again beside them, it would never end
        const messages = charOffset && Number(r.id) === around ? undefined : interleavedMessages(r.node_json)
        return {
          node: NodeId.make(Number(r.id)),
          turn: Number(r.turn),
          user: r.user_text ?? "",
          assistant: r.prose ?? "",
          ...(messages && { messages }),
          ...(cut && { truncated: true }),
        }
      })
      return {
        conversation,
        title: rows[0].title ?? null,
        around,
        turns,
        truncated: anyCut,
      }
    }),
})
