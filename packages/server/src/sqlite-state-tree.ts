import type { Database } from "bun:sqlite"
import { facets } from "@effect-tavern/runtime/src/assembly.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { checkpointObject, checkpointValue } from "./checkpoint.ts"
import { anchorSteps } from "./sqlite-checkpoints.ts"
import { gcSteps, unreachableBeforeNotes } from "./sqlite-queries.ts"
import type { LegacyProduct } from "./sqlite-writing.ts"
// v24 (#331 Wave 3): one state tree. Cards, packs and nodes leave the product / rules era in one step, by cutting keys,
// never by rebuilding what they meant: a card's `rules`, its world and chronicle products and a greeting's `do` go (the
// card's author restates its state as `card.state`); a node keeps its prose, input and context, its old settlement
// (`changes`, readout `answers`, `adjust`, the old `opening` effects, `passageSeed`, `recordTargets`) goes, and it
// folds to the card's initial state. What survives is a reader-facing theater: its shape is a JSON Schema now.

type Json = Record<string, unknown>
type Col = { key: string; type?: string; options?: readonly string[]; catalog?: string }
type Shape = {
  kind?: string
  max?: number
  columns?: readonly Col[]
  keys?: readonly (Col | { key: string; shape: Shape })[]
}

const colSchema = (c: Col): Json =>
  c.type === "int"
    ? { type: "integer" }
    : c.type === "boolean"
      ? { type: "boolean" }
      : c.type === "enum" && c.catalog
        ? { type: "string", "x-catalog": c.catalog }
        : c.type === "enum"
          ? { type: "string", enum: [...(c.options ?? [])] }
          : { type: "string" }

const objectOf = (keys: readonly (Col | { key: string; shape: Shape })[]): Json => ({
  type: "object",
  properties: Object.fromEntries(keys.map((k) => [k.key, "shape" in k ? shapeSchema(k.shape) : colSchema(k)])),
  required: keys.map((k) => k.key),
  additionalProperties: false,
})

/** An old product shape as the JSON Schema a theater declares; a bare text (the default) is none. */
const shapeSchema = (s: Shape | undefined): Json | undefined => {
  switch (s?.kind) {
    case undefined:
    case "text":
      return s?.max === undefined ? undefined : { type: "string", maxLength: s.max }
    case "list":
      return { type: "array", items: { type: "string" }, ...(s.max !== undefined && { maxItems: s.max }) }
    case "table":
      return { type: "array", items: objectOf(s.columns ?? []), ...(s.max !== undefined && { maxItems: s.max }) }
    case "record":
      return objectOf(s.keys ?? [])
    default:
      return undefined
  }
}

/** A theater-role product as a theater; anything else (world state, a chronicle) is gone, and so is a bare toggle
 *  (`{ id, on }`) over an inherited theater: a theater is whole where it is declared, and a toggle has no text. */
const theaterOf = (p: LegacyProduct, inPack: boolean): Json | undefined => {
  if (p.role !== undefined && p.role !== "theater") return undefined
  if (!p.text?.trim()) return undefined
  const schema = shapeSchema(p.shape as Shape | undefined)
  return {
    id: p.id,
    ...(p.label !== undefined && { label: p.label }),
    text: p.text,
    ...(schema && { schema }),
    ...(p.when !== undefined && !inPack && { when: p.when }),
    ...(p.on !== undefined && { on: p.on }),
    ...(p.trigger !== undefined && { trigger: p.trigger }),
    ...(p.surface !== undefined && { surface: p.surface }),
    ...(p.judge !== undefined && { judge: p.judge }),
  }
}

const theatersOf = (products: unknown, inPack: boolean): Json[] =>
  Array.isArray(products)
    ? (products as LegacyProduct[]).flatMap((p): Json[] => {
        const t = theaterOf(p, inPack)
        return t ? [t] : []
      })
    : []

const rewrite = (db: Database, table: string, key: string, fn: (row: Json) => Json) => {
  const rows = db.query<{ key: string; json: string }, []>(`select ${key} as key, json from ${table}`).all()
  const update = db.query(`update ${table} set json = ? where ${key} = ?`)
  for (const r of rows) {
    const before = JSON.parse(r.json) as Json
    const after = fn(before)
    if (after !== before) update.run(JSON.stringify(after), r.key)
  }
}

const packOf = (row: Json): Json => {
  if (!("products" in row)) return row
  const { products, ...rest } = row
  const theaters = theatersOf(products, true)
  return { ...rest, ...(theaters.length && { theaters }) }
}

const cardOf = (row: Json): Json => {
  const { rules, products, media, greetings, passages, ...rest } = row
  const over = (rules as { over?: unknown } | undefined)?.over
  const theaters = theatersOf(products, false)
  const opening = (g: Json) => {
    const { do: _, ...kept } = g
    return kept
  }
  const bound = (b: unknown) => {
    const { product, ...kept } = (b ?? {}) as Json
    return product === undefined ? kept : { ...kept, theater: product }
  }
  const m = media as Json | undefined
  return {
    ...rest,
    ...(over !== undefined && { over }),
    ...(theaters.length && { theaters }),
    ...(Array.isArray(greetings) && { greetings: greetings.map(opening) }),
    ...(Array.isArray(passages) && {
      passages: passages.map((p: Json) => {
        const { digest, ...kept } = opening(p)
        return digest === undefined ? kept : { ...kept, boundary: true }
      }),
    }),
    ...(m && {
      media: {
        ...m,
        ...(Array.isArray(m["illustrations"]) && { illustrations: m["illustrations"].map(bound) }),
        ...(m["bgm"] !== undefined && { bgm: bound(m["bgm"]) }),
      },
    }),
  }
}

const OLD_NODE_KEYS = [
  "changes",
  "answers",
  "adjust",
  "opening",
  "passageSeed",
  "recordTargets",
  "products",
  "opportunities",
  "beats",
  "brief",
  "fired",
  "violated",
] as const

const MIGRATE_NODES_SQL = `update node
set json = json_set(
  json_remove(json, ${OLD_NODE_KEYS.map((k) => `'$.${k}'`).join(", ")}),
  '$.patches', case when json_type(json, '$.patches') = 'array' then json(json_extract(json, '$.patches')) else json('[]') end,
  '$.events', case when json_type(json, '$.events') = 'array' then json(json_extract(json, '$.events')) else json('[]') end,
  '$.theaters', case
    when json_type(json, '$.products') = 'object' then json(json_extract(json, '$.products'))
    when json_type(json, '$.theaters') = 'object' then json(json_extract(json, '$.theaters'))
    else json('{}')
  end
)
where json_type(json, '$.patches') is null
   or ${OLD_NODE_KEYS.map((k) => `json_type(json, '$.${k}') is not null`).join("\n   or ")}`

export function migrateStateTree(db: Database) {
  // Keep the old role declarations until the corresponding node outputs have been cut.
  db.exec(`create temp table retired_products as
    select s.id as story, json_extract(p.value, '$.id') as id from story s join card c on c.id = s.card,
      json_each(c.json, '$.products') p where coalesce(json_extract(p.value, '$.role'), 'theater') != 'theater'
    union
    select s.id, json_extract(product.value, '$.id') from story s
      left join local l on l.card = s.card
      join pack p on p.id = coalesce(s.pack, json_extract(l.json, '$.pack'), (select pack from pack_default where id = 1)),
      json_each(p.json, '$.products') product where coalesce(json_extract(product.value, '$.role'), 'theater') != 'theater';`)

  rewrite(db, "pack", "id", packOf)
  rewrite(db, "card", "id", cardOf)
  // the anchors are cut the same way, so a row nobody edited stays clean and a pin still reverts to what it held
  const anchors = db
    .query<
      { kind: "card" | "pack"; entity_id: string; body: string; origin_edited: number; updated_at: number | null },
      []
    >(
      "select c.kind,c.entity_id,c.origin_edited,c.updated_at,b.body from checkpoint c join blob b on b.hash=c.hash where c.kind in ('card','pack')",
    )
    .all()
  for (const a of anchors) {
    const body = JSON.parse(a.body) as Json
    const migrated = a.kind === "card" ? cardOf(body) : packOf(body)
    const obj = checkpointObject(checkpointValue(a.kind, migrated))
    for (const step of anchorSteps(a.kind, a.entity_id, obj, !!a.origin_edited, a.updated_at))
      db.query(step.sql).run(...(step.params ?? []))
  }
  for (const step of gcSteps(64, unreachableBeforeNotes)) db.exec(step.sql)
  // the facets the shelf files a card by are read off the new card (`fields` from its state, `theaters`)
  const setFacets = db.query("update card set facets = ? where id = ?")
  for (const r of db.query<{ id: string; json: string }, []>("select id, json from card").all())
    try {
      setFacets.run(JSON.stringify(facets(JSON.parse(r.json) as Card)), r.id)
    } catch {
      setFacets.run(null, r.id)
    }
  // Push node cleanup into a single SQLite JSON statement so MyGo `/__db` stays O(1) round-trips.
  db.exec(MIGRATE_NODES_SQL)
  db.exec(`update node set json = json_set(json, '$.theaters', json(coalesce((
    select json_group_object(output.key, case output.type
      when 'object' then json(output.value) when 'array' then json(output.value)
      when 'true' then json('true') when 'false' then json('false') else output.value end)
    from json_each(node.json, '$.theaters') output where output.key not in
      (select id from retired_products where retired_products.story = node.story)
  ), '{}'))) where story in (select story from retired_products);
  drop table retired_products;`)
}

/** v26 repairs keys missed by the v24 cut for libraries already on v25. */
export const migrateStateTreeRemnants = (db: Database): void => {
  db.exec(`
    update routing set json = json_remove(json, '$.stages.decide', '$.stages.check', '$.stageHats.check');
    update node set json = json_remove(json, '$.stages.check');
    update node set json = json_remove(json, '$.stages')
      where json_type(node.json, '$.stages') = 'object'
        and not exists (select 1 from json_each(node.json, '$.stages'));
    update node set json = json_remove(json, '$.sibling') where json_extract(json, '$.sibling') = 'rewrite';

  `)
}
