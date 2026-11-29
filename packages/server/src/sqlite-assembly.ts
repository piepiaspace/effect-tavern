import type { Database } from "bun:sqlite"
import { standaloneProducts, type Local, type LocalAssembly, type Layer } from "@effect-tavern/runtime/src/layer.ts"
import { run } from "./sqlite-batch.ts"

type Shelf = Pick<Local, "tags" | "persona">
export type LocalEdit = { assembly: LocalAssembly } | { shelf: Shelf }

// Read only the requested mounts and the declarations needed to validate explicit picks.
// A mounted pack with no requested picks contributes just its ID.
const snapshot = `select l.json as current, (
  select json_group_array(json_object('id',p.id,'products',(
    select json_group_array(json(item.value)) from json_each(p.json,'$.products') item
    where item.value ->> '$.id' in (select value from json_each(request.value))
  ))) from json_each(?2) request join pack p on p.id=request.key
) as packs from card c left join local l on l.card=c.id where c.id=?1`
const unchanged = `exists(select 1 from (${snapshot}) where current is ?3 and packs=?4)`

export function editLocal(db: Database, card: string, edit: LocalEdit): Local | undefined {
  const requested = new Map<string, string[]>()
  if ("assembly" in edit) {
    for (const id of edit.assembly.mounts ?? []) requested.set(id, [])
    for (const ref of edit.assembly.products ?? []) {
      if (ref.fromPack === undefined) continue
      const ids = requested.get(ref.fromPack) ?? []
      ids.push(ref.id)
      requested.set(ref.fromPack, ids)
    }
  }
  const targets = JSON.stringify(Object.fromEntries(requested))
  const identity = { id: "local", name: card, card }
  for (;;) {
    const state = db.query<{ current: string | null; packs: string }, [string, string]>(snapshot).get(card, targets)
    if (!state) return undefined
    const local: Local = state.current === null ? identity : JSON.parse(state.current)
    const source = "assembly" in edit ? edit.assembly : local
    const shelf = "shelf" in edit ? edit.shelf : local
    let mounts = source.mounts
    let products = source.products
    if ("assembly" in edit) {
      const packs = new Map(
        (JSON.parse(state.packs) as Pick<Layer, "id" | "products">[]).map((pack) => [
          pack.id,
          standaloneProducts({ ...pack, name: pack.id }),
        ]),
      )
      mounts = [...new Set(mounts)].filter((id) => packs.has(id))
      products = [...new Map(products?.map((ref) => [ref.id, ref])).values()].filter(
        (ref) => ref.fromPack === undefined || packs.get(ref.fromPack)?.has(ref.id),
      )
    }
    const { user: _user, ...names } = source.names ?? {}
    const fields = {
      ...(mounts?.length && { mounts }),
      ...(products?.length && { products }),
      ...(Object.keys(source.switches ?? {}).length && { switches: source.switches }),
      ...(Object.keys(names).length && { names }),
      ...(shelf.tags?.length && { tags: shelf.tags }),
      ...(shelf.persona !== undefined && { persona: shelf.persona }),
    }
    const next = { ...identity, ...fields }
    const args = [card, targets, state.current, state.packs] as const
    // Validation uses the runtime's standalone-product rules. Recheck those declarations and
    // the shelf row inside the actual write, retrying if another writer changed either.
    if (Object.keys(fields).length) {
      if (
        db
          .query(`insert or replace into local(card,json) select ?1,?5 where ${unchanged}`)
          .run(...args, JSON.stringify(next)).changes
      )
        return next
    } else if (
      state.current === null ||
      db.query(`delete from local where card=?1 and ${unchanged}`).run(...args).changes
    )
      return next
  }
}

/** Removing a pack or replacing its declarations affects only local rows naming that pack. */
export function prunePack(id: string, productIds?: Iterable<string>) {
  const steps = []
  if (!productIds)
    steps.push(
      run(
        `update local set json=json_patch(json,json_object('mounts',json((
    select nullif(json_group_array(value),'[]') from json_each(local.json,'$.mounts') where value<>?1
  )))) where exists(select 1 from json_each(local.json,'$.mounts') where value=?1)`,
        id,
      ),
    )
  const invalid = `value ->> '$.fromPack' is ?1 and value ->> '$.id' not in (select value from json_each(?2))`
  steps.push(
    run(
      `update local set json=json_patch(json,json_object('products',json((
    select nullif(json_group_array(json(value)),'[]') from json_each(local.json,'$.products') where not (${invalid})
  )))) where exists(select 1 from json_each(local.json,'$.products') where ${invalid})`,
      id,
      JSON.stringify([...(productIds ?? [])]),
    ),
  )
  steps.push(removeEmptyLocals())
  return steps
}

export const removeEmptyLocals = () =>
  run(`delete from local where not exists
  (select 1 from json_each(local.json) where key not in ('id','name','card'))`)
