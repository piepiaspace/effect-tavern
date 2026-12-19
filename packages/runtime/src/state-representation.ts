import { Schema, SchemaRepresentation } from "effect"
import { renderTsType } from "./state-schema.ts"

/** Effect's own revivers, every check a state schema compiles to (`isInt`, bounds, patterns): a branch revived with none
 *  throws on the first constrained number. The module lists them one export each. */
const revivers = (Object.values(SchemaRepresentation) as unknown[]).filter(
  (v): v is SchemaRepresentation.AnyReviver =>
    typeof v === "object" && v !== null && "id" in v && "payloadSchema" in v && "revive" in v,
)

const schemas = new WeakMap<
  SchemaRepresentation.References,
  WeakMap<SchemaRepresentation.Representation, { readonly schema: Schema.Top; readonly is: (v: unknown) => boolean }>
>()

/** The schema a type of the state stands for, revived once per type: what a place's value is checked against. */
export const schemaOf = (
  representation: SchemaRepresentation.Representation,
  references: SchemaRepresentation.References,
): { readonly schema: Schema.Top; readonly is: (v: unknown) => boolean } => {
  let cache = schemas.get(references)
  if (!cache) schemas.set(references, (cache = new WeakMap()))
  let hit = cache.get(representation)
  if (!hit) {
    const schema = SchemaRepresentation.fromRepresentation({ representation, references }, { revivers })
    cache.set(representation, (hit = { schema, is: Schema.is(schema) }))
  }
  return hit
}

export const selectVisibleUnionBranch = (
  branches: readonly SchemaRepresentation.Representation[],
  references: SchemaRepresentation.References,
  value: Schema.Json,
): SchemaRepresentation.Representation | undefined => branches.find((branch) => schemaOf(branch, references).is(value))

const safeTypeName = (raw: string): string => {
  const name = raw.replace(/[^A-Za-z0-9_$]/g, "_")
  return /^[A-Za-z_$]/.test(name) ? name : `Ref_${name}`
}

export const renderTsSignature = (
  rep: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
): string => {
  const names: Record<string, string> = {}
  const used = new Set<string>()
  for (const ref of Object.keys(refs)) {
    const base = `Ref_${safeTypeName(ref)}`
    let name = base
    let suffix = 2
    while (used.has(name)) name = `${base}_${suffix++}`
    names[ref] = name
    used.add(name)
  }
  const state = `type State = ${renderTsType(rep, refs, 0, new Set(), names)};`
  const declarations = Object.entries(refs)
    .map(([ref, target]) => `type ${names[ref]} = ${renderTsType(target, refs, 0, new Set([ref]), names)};`)
    .join("\n")
  return declarations ? `${state}\n${declarations}` : state
}
