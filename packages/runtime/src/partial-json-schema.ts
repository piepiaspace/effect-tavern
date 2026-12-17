const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Object drafts merge recursively, while array items replace complete values. Specialize shared references
 * for each context so recursive definitions retain the appropriate required fields. */
export const partialJsonSchema = (schema: Record<string, unknown>): Record<string, unknown> => {
  const definitions: Record<string, unknown> = { ...(isRecord(schema.$defs) ? schema.$defs : {}) }
  const references = new Map<string, string>()

  const specialize = (ref: string, complete: boolean): string => {
    if (ref !== "#" && !ref.startsWith("#/")) return ref
    const tokens =
      ref === "#"
        ? []
        : ref
            .slice(2)
            .split("/")
            .map((key) => key.replace(/~1/g, "/").replace(/~0/g, "~"))
    let target: unknown = schema
    for (const token of tokens) target = isRecord(target) ? target[token] : undefined
    if (!isRecord(target) && typeof target !== "boolean") return ref
    const cacheKey = `${complete}:${ref}`
    const existing = references.get(cacheKey)
    if (existing) return existing
    const base = `${complete ? "Full" : "Partial"}_${tokens.at(-1) ?? "Root"}`
    let name = base
    let suffix = 2
    while (Object.hasOwn(definitions, name)) name = `${base}_${suffix++}`
    const pointer = `#/$defs/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`
    references.set(cacheKey, pointer)
    definitions[name] = true
    definitions[name] = walk(target, complete)
    return pointer
  }

  const walk = (node: unknown, complete: boolean): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item, complete))
    if (!isRecord(node)) return node
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      if (key === "required" && !complete) continue
      if (key === "$ref" && typeof value === "string") {
        result[key] = specialize(value, complete)
      } else if (key === "items" || key === "prefixItems" || key === "contains") {
        result[key] = walk(value, true)
      } else if (["properties", "patternProperties", "dependentSchemas"].includes(key) && isRecord(value)) {
        result[key] = Object.fromEntries(
          Object.entries(value).map(([name, property]) => [name, walk(property, complete)]),
        )
      } else if (["additionalProperties", "anyOf", "oneOf", "allOf", "if", "then", "else", "not"].includes(key)) {
        result[key] = walk(value, complete)
      } else {
        result[key] = value
      }
    }
    return result
  }
  const result = walk(schema, false) as Record<string, unknown>
  if (Object.keys(definitions).length) result.$defs = definitions
  return result
}

/** The state schema without the properties card.logic owns (`"x-authority": "logic"`, state-authority.ts): what a
 *  writer other than card.logic may write. */
export const withoutLogicOwned = (schema: Record<string, unknown>): Record<string, unknown> => {
  const defs = (schema.$defs ?? {}) as Record<string, unknown>
  const owned = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false
    const n = node as Record<string, unknown>
    if (n["x-authority"] === "logic") return true
    return typeof n.$ref === "string" && n.$ref.startsWith("#/$defs/") && owned(defs[n.$ref.slice(8)])
  }
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!node || typeof node !== "object") return node
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        const kept = Object.entries(v as Record<string, unknown>).filter(([, p]) => !owned(p))
        out[k] = Object.fromEntries(kept.map(([name, p]) => [name, walk(p)]))
      } else out[k] = walk(v)
    }
    if (Array.isArray(out.required) && out.properties && typeof out.properties === "object")
      out.required = (out.required as string[]).filter((r) => Object.hasOwn(out.properties as object, r))
    return out
  }
  return walk(schema) as Record<string, unknown>
}
