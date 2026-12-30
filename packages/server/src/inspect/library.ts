// A library file (`tavern.db`) of any version, read and never written: the connection is read-only, and a file no process
// has open (no `-wal` beside it) is opened `immutable`, so SQLite makes no `-wal` or `-shm` next to someone's copy and
// a read-only directory is no obstacle. What a version lacks is read as absent: every statement is built from the
// tables and columns the file has, never from the version it is stamped with.
import { DatabaseSync } from "node:sqlite"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { REFS } from "./backup.ts"
import { isObj, messageOf, num, Refusal, str, type Obj } from "./raw.ts"
import { decodeStoredCall } from "./stored-text.ts"
import type { Blob, BlobRef, Conversation, FiledCallRow, Opened, RawNode, TreeSource } from "./source.ts"

const connect = (path: string): DatabaseSync => {
  const full = resolve(path)
  if (existsSync(`${full}-wal`)) return new DatabaseSync(full, { readOnly: true })
  const url = full
    .replaceAll("\\", "/")
    .split("/")
    .map(encodeURIComponent)
    .join("/")
    .replace(/^([A-Za-z])%3A/, "/$1:")
  return new DatabaseSync(`file:${url}?immutable=1`, { readOnly: true })
}

/** Every table that keeps a text alive (sqlite-queries.ts `unreachable`), and what its edge is called here. */
const EDGES: { table: string; column: string; kind: string }[] = [
  { table: "note_ref", column: "hash", kind: "note" },
  { table: "tool_ref", column: "hash", kind: "tool" },
  { table: "attachment_ref", column: "hash", kind: "attachment" },
  { table: "call_ref", column: "hash", kind: "call" },
  { table: "anchor", column: "hash", kind: "version" },
  { table: "checkpoint", column: "hash", kind: "version" },
  { table: "mutation_receipt", column: "before_hash", kind: "receipt" },
  { table: "mutation_receipt", column: "after_hash", kind: "receipt" },
  { table: "card_draft", column: "hash", kind: "draft" },
  { table: "card_draft", column: "base_hash", kind: "draft" },
  { table: "card_draft", column: "head_hash", kind: "draft" },
  { table: "card_draft_step", column: "hash", kind: "draft" },
]
const NODE_EDGES = ["note_ref", "tool_ref", "attachment_ref"]
/** What keeps a node's stored media (sqlite-media.ts), and whether its text alone names it. */
const MEDIA_EDGES = [
  { table: "node_media", text: 0 },
  { table: "legacy_node_media", text: 1 },
]
/** What a library of today keeps its conversations in: one that lacks some is read without them, and says so. */
const EXPECTED = ["story", "node", "call", "blob", "call_ref", "note_ref", "tool_ref", "attachment_ref"]

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`

const readLibrary = (db: DatabaseSync, bytes: number): Opened => {
  const all = (sql: string, ...params: (string | number)[]): Obj[] => db.prepare(sql).all(...params)
  const one = (sql: string, ...params: (string | number)[]): Obj => all(sql, ...params)[0] ?? {}

  db.exec("begin") // one snapshot for every read, should a tavern be writing
  const version = num(one("pragma user_version")["user_version"]) ?? 0
  const columns = new Map<string, string[]>()
  const tables =
    "select name from sqlite_master where type = 'table' and sql not like 'create virtual table%' order by 1"
  for (const t of all(tables)) {
    const name = str(t["name"]) ?? ""
    columns.set(
      name,
      all(`pragma table_info(${quoted(name)})`).map((c) => str(c["name"]) ?? ""),
    )
  }
  const has = (table: string, ...needed: string[]): boolean => {
    const own = columns.get(table)
    return own !== undefined && needed.every((c) => own.includes(c))
  }

  const notes: string[] = []
  const absent = EXPECTED.filter((t) => !columns.has(t))
  if (absent.length) notes.push(`tables this library does not have: ${absent.join(", ")}`)
  const readable = has("node", "story", "id", "parent", "json")
  if (!readable) notes.push("no node table to read a tree from")
  const hasBlobs = has("blob", "hash", "body")
  const hasCalls = has("call", "seq", "story", "node", "json")
  const callRefs = hasCalls && has("call_ref", "seq", "hash")

  const conversations: Conversation[] = []
  if (has("story", "id")) {
    const titled = has("card", "id", "title") && has("story", "card")
    const column = (name: string): string => (has("story", name) ? `s.${name}` : `null as ${name}`)
    const rows = all(
      `select s.id, ${["kind", "title", "card", "head"].map(column).join(", ")},
         ${titled ? "c.title" : "null"} as card_title from story s
         ${titled ? "left join card c on c.id = s.card" : ""}
         order by ${has("story", "updated") ? "s.updated desc, " : ""}s.id desc`,
    )
    for (const r of rows)
      conversations.push({
        kind: str(r["kind"]) ?? "story",
        id: num(r["id"]) ?? null,
        title: str(r["title"]) ?? null,
        card: str(r["card_title"]) ?? str(r["card"]) ?? null,
        head: num(r["head"]) ?? null,
      })
  }

  const parsed = (r: Obj): RawNode | undefined => {
    try {
      const json: unknown = JSON.parse(str(r["json"]) ?? "")
      if (isObj(json))
        return { id: num(r["id"]) ?? 0, parent: num(r["parent"]) ?? null, bytes: num(r["bytes"]) ?? 0, json }
    } catch {
      // the caller counts it
    }
    return undefined
  }
  const nodeColumns = "id, parent, json, length(cast(json as blob)) as bytes"

  const bodyOf = (hash: string): string | undefined =>
    hasBlobs ? str(one("select body from blob where hash = ?", hash)["body"]) : undefined
  const filed = (r: Obj): FiledCallRow => {
    const seq = num(r["seq"]) ?? 0
    try {
      const row: unknown = JSON.parse(str(r["json"]) ?? "")
      return { seq, call: decodeStoredCall(row, (hash) => bodyOf(hash) ?? `[missing text ${hash}]`), problem: "" }
    } catch (e) {
      return { seq, call: null, problem: messageOf(e) }
    }
  }

  const refsOf = (hash: string): { kinds: string[]; refs: BlobRef[]; refCount: number } => {
    const kinds: string[] = []
    for (const e of EDGES)
      if (has(e.table, e.column) && !kinds.includes(e.kind))
        if (all(`select 1 as found from ${e.table} where ${e.column} = ? limit 1`, hash).length) kinds.push(e.kind)
    const edges = NODE_EDGES.filter((t) => has(t, "story", "node", "hash")).map(
      (t) => `select story, node from ${t} where hash = ?1`,
    )
    if (callRefs) edges.push("select c.story, c.node from call_ref r join call c on c.seq = r.seq where r.hash = ?1")
    if (!edges.length) return { kinds, refs: [], refCount: 0 }
    const rows = all(`${edges.join(" union ")} order by 1, 2`, hash)
    const refs: BlobRef[] = []
    for (const r of rows.slice(0, REFS)) refs.push({ conversation: num(r["story"]) ?? null, node: num(r["node"]) ?? 0 })
    return { kinds, refs, refCount: rows.length }
  }

  const tree: TreeSource = {
    conversations,
    each: (c, visit) => {
      let broken = 0
      if (!readable || c.id === null) return broken
      for (const row of db.prepare(`select ${nodeColumns} from node where story = ? order by id`).iterate(c.id)) {
        const node = parsed(row)
        if (node) visit(node)
        else broken++
      }
      return broken
    },
    node: (c, id) => {
      if (!readable || c.id === null) return undefined
      const row = one(`select ${nodeColumns} from node where story = ? and id = ?`, c.id, id)
      if (row["id"] === undefined) return undefined
      const node = parsed(row)
      if (!node) throw new Refusal("file-unreadable", `the JSON of node #${id} is damaged`)
      return node
    },
    body: bodyOf,
    blobs: (only, most) => {
      if (!hasBlobs) return { total: 0, bytes: 0, top: [] }
      const size = has("blob", "byte_len") ? "byte_len" : "length(cast(body as blob))"
      const edges = NODE_EDGES.filter((t) => has(t, "story", "hash")).map(
        (t) => `select hash from ${t} where story = ?1`,
      )
      if (callRefs) edges.push("select r.hash from call_ref r join call c on c.seq = r.seq where c.story = ?1")
      const scoped = only !== undefined && only.id !== null
      const where = scoped ? `where hash in (${edges.length ? edges.join(" union ") : "select null"})` : ""
      const params = scoped && edges.length && only.id !== null ? [only.id] : []
      const sums = one(`select count(*) as total, coalesce(sum(${size}), 0) as bytes from blob ${where}`, ...params)
      const top: Blob[] = []
      const limit = most ? ` limit ${most}` : ""
      for (const r of all(`select hash, ${size} as bytes from blob ${where} order by 2 desc, 1${limit}`, ...params)) {
        const hash = str(r["hash"]) ?? ""
        const found = refsOf(hash)
        top.push({
          hash,
          bytes: num(r["bytes"]) ?? 0,
          kinds: found.kinds,
          refs: found.refs,
          refCount: found.refCount,
        })
      }
      return { total: num(sums["total"]) ?? 0, bytes: num(sums["bytes"]) ?? 0, top }
    },
    hashes: (prefix) =>
      hasBlobs
        ? all("select hash from blob where substr(hash, 1, ?) = ? order by hash", prefix.length, prefix).map(
            (r) => str(r["hash"]) ?? "",
          )
        : [],
    calls: (c, node) =>
      hasCalls && c.id !== null
        ? all("select seq, json from call where story = ? and node = ? order by seq", c.id, node).map(filed)
        : [],
    failedCalls: (c) =>
      hasCalls && c.id !== null
        ? all(
            `select seq, node, json from call where story = ? and json_valid(json) and
               coalesce(json_type(json, '$.call.fault'), json_type(json, '$.call.wireError'),
                 json_type(json, '$.fault'), json_type(json, '$.wireError')) is not null order by seq`,
            c.id,
          ).map((r) => ({ node: num(r["node"]) ?? 0, row: filed(r) }))
        : [],
    media: (c, node) => {
      const edges = MEDIA_EDGES.filter(({ table }) => has(table, "story", "node", "hash")).map(
        ({ table, text }) => `select hash, ${text} as text from ${table} where story = ?1 and node = ?2`,
      )
      if (c.id === null || !edges.length || !has("media_blob", "hash", "mime", "byte_len")) return undefined
      return all(
        `select b.hash, b.mime, b.byte_len as bytes, min(e.text) as text
           from (${edges.join(" union all ")}) e join media_blob b on b.hash = e.hash group by b.hash order by b.hash`,
        c.id,
        node,
      ).map((r) => ({
        hash: str(r["hash"]) ?? "",
        mime: str(r["mime"]) ?? "?",
        bytes: num(r["bytes"]) ?? 0,
        text: r["text"] === 1,
      }))
    },
    close: () => db.close(),
  }

  const rows: Obj = {}
  for (const name of columns.keys())
    if (!name.startsWith("sqlite_") && !name.startsWith("node_fts"))
      rows[name] = num(one(`select count(*) as n from ${quoted(name)}`)["n"]) ?? 0
  const pages = one(
    "select page_size, page_count, freelist_count from pragma_page_size, pragma_page_count, pragma_freelist_count",
  )
  return {
    about: { format: "library", version, bytes, facts: { userVersion: version, pages, absent, rows }, notes },
    tree,
  }
}

export const openLibrary = (path: string, bytes: number): Opened => {
  const db = connect(path)
  try {
    return readLibrary(db, bytes)
  } catch (e) {
    db.close()
    throw e
  }
}
