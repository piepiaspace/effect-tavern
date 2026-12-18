// The ranks of libraries before layer.ts and #239, folded once into what a library holds now: the `player` row and a
// `base` row into the harness overlay (`foldRanks`, in `rebase`), and that overlay over the first-party pack into an
// ordinary pack the install stands on by default (`defaultPack`, a step of `steps`). Both live in sqlite-schema.ts's walk.
import { CardId, PackId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import type { Database } from "bun:sqlite"
import type { LegacyFragment } from "./sqlite-entries.ts"
import { legacyStarter } from "./sqlite-starter.ts"
import type { LegacyProduct, OldPack } from "./sqlite-writing.ts"

type Row = Record<string, unknown>
const parse = <T>(r: Row | null): T | undefined => (r ? (JSON.parse(r["json"] as string) as T) : undefined)
const set = <V>(k: string, v: V | undefined) => (v === undefined || (Array.isArray(v) && !v.length) ? {} : { [k]: v })
/** The shape of the `player` row before layer.ts, as far as the one-shot below reads it. */
interface OldPlayer {
  writing?: Record<string, unknown> & { lexicon?: unknown[] }
  global?: { mode?: string }[]
  forCard?: Record<string, { mode?: string }[]>
  persona?: Record<string, string>
  packs?: Record<string, string[]>
  names?: Record<string, Record<string, string>>
  tags?: Record<string, string[]>
  defaults?: { global?: string; forCard?: string }
  asks?: { id: string; text?: string }[]
  products?: Record<string, boolean>
  theaters?: { id: string }[]
  snippets?: unknown[]
  format?: unknown[]
}
/** A row as stored before #239: its questions to the model (`asks`) beside it. */
type Asked = Partial<OldPack> & {
  fragments?: readonly LegacyFragment[]
  asks?: readonly { id: string; text?: string }[]
}
/** The old row as the new rows. Global → the harness overlay (`defaultPack` folds it into the default pack), per-card
 *  maps → a local row per card. What a default mode said is written on the fragment. The product toggles go on the
 *  overlay and on each local row: a toggle was the last word over a pack's 小剧场, and only a rank above the packs still is. */
const fromPlayer = (p: OldPlayer): { overlay: Asked; locals: Local[] } => {
  const { lexicon, ...switches } = p.writing ?? {}
  const toggles = Object.entries(p.products ?? {}).map(([id, on]) => ({ id, on }))
  const moded = (fs: readonly { mode?: string }[] | undefined, mode: string | undefined) =>
    fs?.map((f) => ({ ...f, ...((f.mode ?? mode) && { mode: f.mode ?? mode }) }))
  const overlay = {
    id: PackId.make("harness"),
    name: "内置",
    ...set("fragments", moded(p.global, p.defaults?.global ?? "yield")),
    ...(Object.keys(switches).length && { switches }),
    ...set(
      "asks",
      p.asks?.flatMap((a) => (a.text === undefined ? [] : [{ id: a.id, text: a.text }])),
    ),
    ...set("products", [...(p.theaters ?? []), ...toggles]),
    ...set("lexicon", lexicon),
    ...set("snippets", p.snippets),
    ...set("format", p.format),
  }
  const cards = new Set([p.forCard, p.persona, p.packs, p.names, p.tags].flatMap((m) => Object.keys(m ?? {})))
  const locals = [...cards].map((card) => ({
    id: "local",
    name: card,
    card: CardId.make(card),
    ...set("fragments", moded(p.forCard?.[card], p.defaults?.forCard)),
    ...set("products", toggles),
    ...set("names", p.names?.[card]),
    ...set("mounts", p.packs?.[card]),
    ...set("persona", p.persona?.[card]),
    ...set("tags", p.tags?.[card]),
  }))
  return { overlay, locals }
}
/** A row folded into the overlay: each list the overlay's first, the row's copy standing on a shared key (it was the higher
 *  rank), a product patch merged field by field. */
const foldIn = (o: Asked, r: Asked): Asked => {
  const list = <T>(a: readonly T[] = [], b: readonly T[] = [], key: (x: T) => unknown) => [
    ...new Map([...a, ...b].map((x) => [key(x), x])).values(),
  ]
  const products = new Map<string, LegacyProduct>()
  for (const p of [...(o.products ?? []), ...(r.products ?? [])]) products.set(p.id, { ...products.get(p.id), ...p })
  const switches = { ...o.switches, ...r.switches }
  const switchSentences = { ...o.switchSentences, ...r.switchSentences }
  const names = { ...o.names, ...r.names }
  return {
    ...set(
      "fragments",
      list(o.fragments, r.fragments, (x) => x.id),
    ),
    ...(Object.keys(switches).length && { switches }),
    ...(Object.keys(switchSentences).length && { switchSentences }),
    ...set(
      "asks",
      list(o.asks, r.asks, (x) => x.id),
    ),
    ...set("products", [...products.values()]),
    ...set(
      "entries",
      list(o.entries, r.entries, (x) => x.id),
    ),
    ...set(
      "lexicon",
      list(o.lexicon, r.lexicon, (x) => x.pattern),
    ),
    ...(o.polish !== undefined && { polish: o.polish }),
    ...set(
      "snippets",
      list(o.snippets, r.snippets, (x) => x.name),
    ),
    ...set(
      "format",
      list(o.format, r.format, (x) => x.label),
    ),
    ...(Object.keys(names).length && { names }),
  }
}
/** A row's `product.<id>` asks as product patches (a text the row's own patch writes stands), its other asks gone: the
 *  harness's wording is code now (#239). */
const unasked = ({ asks, ...r }: Asked): Asked => {
  const products = new Map((r.products ?? []).map((p) => [p.id, p]))
  for (const a of asks ?? []) {
    const id = a.id.startsWith("product.") ? ProductId.make(a.id.slice("product.".length)) : undefined
    if (id === undefined || !a.text?.trim()) continue
    const p = products.get(id)
    if (p?.text === undefined) products.set(id, { ...p, id, text: a.text })
  }
  return { ...r, ...set("products", [...products.values()]) }
}
/** #239: no harness row. Every row's asks go (`unasked`); the overlay folds over the first-party pack into an ordinary
 *  pack the install stands on by default, or, with none, the first-party pack is seeded as that default. A fresh library
 *  walks this once at creation, so a player who later deletes every pack is never given one again. */
export const defaultPack = (db: Database) => {
  db.exec("create table if not exists pack_default (id integer primary key check (id = 1), pack text not null)")
  for (const [table, key] of [
    ["pack", "id"],
    ["local", "card"],
  ] as const)
    for (const r of db
      .query(`select ${key} as key, json from ${table} where json_extract(json, '$.asks') is not null`)
      .all() as Row[])
      db.query(`update ${table} set json = ? where ${key} = ?`).run(
        JSON.stringify(unasked(parse<Asked>(r)!)),
        r["key"] as string,
      )
  const ids = new Set((db.query("select id from pack").all() as Row[]).map((r) => r["id"] as string))
  let id = "starter"
  for (let i = 2; ids.has(id); i++) id = `starter-${i}`
  const { name, ...starter } = legacyStarter
  const overlay = parse<Asked>(db.query("select json from pack where id = 'harness'").get() as Row | null)
  // The overlay's old slots already replaced these starter defaults before fragments became entries.
  const overridden = new Set(overlay?.fragments?.map((f) => f.id))
  const defaults = { ...starter, entries: starter.entries?.filter((e) => !overridden.has(e.id)) }
  db.query("insert into pack (id, name, json) values (?, ?, ?)").run(
    id,
    name,
    JSON.stringify(overlay ? foldIn(defaults, overlay) : starter),
  )
  db.query("delete from pack where id = 'harness'").run()
  db.query("insert or replace into pack_default (id, pack) values (1, ?)").run(id)
}
/** The player row and the `base` row of an unversioned library, once, into the harness overlay (`defaultPack` folds it
 *  later); inside `rebase`'s transaction. */
export const foldRanks = (db: Database) => {
  const q = (sql: string) => db.query(sql)
  /** `r` over the stored overlay; no row when nothing is in it. */
  const intoOverlay = ({ id: _i, name: _n, ...r }: Asked) => {
    const had = parse<Asked>(q("select json from pack where id = 'harness'").get() as Row | null)
    const merged = foldIn(had ?? {}, r)
    if (Object.keys(merged).length)
      q("insert or replace into pack (id, name, json) values ('harness', '内置', ?)").run(JSON.stringify(merged))
  }
  // The player row of a library from before layer.ts, once, and the table with it. A pack row's `theaters` become its
  // product patches (`Pack` is a `Layer` now); an older `products` map, which turned nothing on, goes.
  if (q("select 1 from sqlite_master where type = 'table' and name = 'player'").get()) {
    const old = parse<OldPlayer>(q("select json from player where id = 1").get() as Row | null)
    for (const r of q("select id, json from pack").all() as Row[]) {
      const { theaters, products, ...rest } = parse<{ theaters?: unknown[]; products?: unknown }>(r)!
      const kept = [...(theaters ?? []), ...(Array.isArray(products) ? products : [])]
      q("update pack set json = ? where id = ?").run(
        JSON.stringify({ ...rest, ...(kept.length && { products: kept }) }),
        r["id"] as string,
      )
    }
    if (old) {
      const { overlay, locals } = fromPlayer(old)
      intoOverlay(overlay)
      for (const l of locals)
        q("insert or replace into local (card, json) values (?, ?)").run(l.card, JSON.stringify(l))
    }
    db.exec("drop table player")
  }
  // The `base` row, a rank of its own until #69 §十, once, into the overlay. It stood above the card, where a fragment with
  // no mode overrode; the overlay's default yields, so what it said is written down.
  const base = parse<Asked>(q("select json from pack where id = 'base'").get() as Row | null)
  if (base) {
    intoOverlay({
      ...base,
      ...set(
        "fragments",
        base.fragments?.map((f) => ({ ...f, mode: f.mode ?? "override" })),
      ),
    })
    q("delete from pack where id = 'base'").run()
  }
}
