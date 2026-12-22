import { Schema } from "effect"

type StandardInput = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

const standardJsonSchemaCache = new WeakMap<object, ReturnType<typeof Schema.toStandardJSONSchemaV1>>()
const standardDefaultCache = new WeakMap<object, unknown>()

export const standard = <S extends StandardInput>(s: S, options?: Parameters<typeof Schema.toStandardSchemaV1>[1]) => {
  if (options === undefined) {
    const hit = standardDefaultCache.get(s)
    if (hit)
      return hit as {
        "~standard": ReturnType<typeof Schema.toStandardSchemaV1<S>>["~standard"] & {
          jsonSchema: ReturnType<typeof Schema.toStandardJSONSchemaV1<S>>["~standard"]["jsonSchema"]
        }
      }
  }
  const v = Schema.toStandardSchemaV1(s, options)
  let j = standardJsonSchemaCache.get(s) as ReturnType<typeof Schema.toStandardJSONSchemaV1<S>> | undefined
  if (!j) {
    j = Schema.toStandardJSONSchemaV1(s)
    standardJsonSchemaCache.set(s, j)
  }
  const out = { "~standard": { ...v["~standard"], jsonSchema: j["~standard"].jsonSchema } }
  if (options === undefined) standardDefaultCache.set(s, out)
  return out
}
