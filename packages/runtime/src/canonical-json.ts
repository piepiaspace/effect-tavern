import type { Schema } from "effect"

const sortedJson = (value: Schema.Json): string => {
  if (Array.isArray(value)) return "[" + value.map(sortedJson).join(",") + "]"
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  const object = value as Schema.JsonObject
  return (
    "{" +
    Object.keys(object)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + sortedJson(object[k]))
      .join(",") +
    "}"
  )
}

/** Sort the actual JSON projection SQLite would store, including omitted properties and array holes. */
export function canonicalJson(value: unknown): string {
  const json = JSON.stringify(value)
  if (json === undefined) throw new TypeError("Expected a JSON value")
  return sortedJson(JSON.parse(json))
}
