import { Schema, SchemaRepresentation } from "effect"

const validators = new WeakMap<
  SchemaRepresentation.References,
  Map<SchemaRepresentation.Representation, (value: unknown) => boolean>
>()

export const selectVisibleUnionBranch = (
  branches: readonly SchemaRepresentation.Representation[],
  references: SchemaRepresentation.References,
  value: Schema.Json,
): SchemaRepresentation.Representation | undefined => {
  let cache = validators.get(references)
  if (!cache) {
    cache = new Map()
    validators.set(references, cache)
  }
  return branches.find((branch) => {
    let matches = cache.get(branch)
    if (!matches) {
      matches = Schema.is(
        SchemaRepresentation.fromRepresentation({ representation: branch, references }, { revivers: [] }),
      )
      cache.set(branch, matches)
    }
    return matches(value)
  })
}
