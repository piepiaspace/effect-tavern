// The model-name table (names.ts) as last fetched: one row, with its time and the ETag it came with.
import type { Names } from "@effect-tavern/provider/src/names.ts"
import type { Database } from "bun:sqlite"

/** A cache: an undated table from before goes whole, and the next start fetches another. */
export const NAMES_TABLE_SQL =
  "create table if not exists names (id integer primary key check (id = 1), etag text, at integer not null, json text not null)"

export interface FetchedNames {
  at: number
  etag: string | null
  names: Names
}

export const nameStore = (db: Database, onWrite?: () => void) => ({
  read: (): FetchedNames | undefined => {
    const r = db.query<{ etag: string | null; at: number; json: string }, []>("select etag, at, json from names").get()
    return r ? { etag: r.etag, at: r.at, names: JSON.parse(r.json) as Names } : undefined
  },
  write: (t: FetchedNames) => {
    db.query("insert or replace into names (id, etag, at, json) values (1, ?, ?, ?)").run(
      t.etag,
      t.at,
      JSON.stringify(t.names),
    )
    onWrite?.()
  },
})
