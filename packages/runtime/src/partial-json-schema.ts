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

const marked = (n: unknown) => isRecord(n) && n["x-authority"] === "logic"
const UNIONS = ["anyOf", "oneOf"] as const

/** The state schema as a writer other than card.logic may write it (`"x-authority": "logic"`, state-authority.ts): an
 *  owned property gone, an owned union branch gone, owned open keys closed. A node is owned when it is marked, refers to
 *  an owned definition, holds owned items, or every branch of its union is owned. */
export const withoutLogicOwned = (schema: Record<string, unknown>): Record<string, unknown> => {
  const defs = isRecord(schema.$defs) ? schema.$defs : {}
  const owned = (node: unknown, seen: ReadonlySet<string> = new Set()): boolean => {
    if (!isRecord(node)) return false
    if (marked(node)) return true
    const ref = typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/") ? node.$ref.slice(8) : undefined
    if (ref !== undefined && !seen.has(ref) && owned(defs[ref], new Set([...seen, ref]))) return true
    if (owned(node.items, seen)) return true
    return UNIONS.some((k) => Array.isArray(node[k]) && node[k].length > 0 && node[k].every((b) => owned(b, seen)))
  }
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!isRecord(node)) return node
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node)) {
      if (k === "properties" && isRecord(v))
        out[k] = Object.fromEntries(Object.entries(v).flatMap(([name, p]) => (owned(p) ? [] : [[name, walk(p)]])))
      else if ((UNIONS as readonly string[]).includes(k) && Array.isArray(v))
        out[k] = v.filter((b) => !owned(b)).map(walk)
      else if (k === "additionalProperties" && owned(v)) out[k] = false
      else out[k] = walk(v)
    }
    if (Array.isArray(out.required) && isRecord(out.properties))
      out.required = (out.required as string[]).filter((r) => Object.hasOwn(out.properties as object, r))
    return out
  }
  return walk(schema) as Record<string, unknown>
}

/** Each mark of `"x-authority": "logic"` in a schema where it is written, the outermost of a subtree: its place in the
 *  schema (`.properties.boss.anyOf.0.properties.hp`) and the field it stands for as an author names it (`boss.hp`,
 *  `enemies[].hp`, `counters.*`; a definition by its name). */
export const logicMarks = (schema: Record<string, unknown>): { readonly at: string; readonly name: string }[] => {
  const out: { at: string; name: string }[] = []
  const join = (name: string, key: string) => (name ? `${name}.${key}` : key)
  const walk = (node: unknown, at: string, name: string) => {
    if (!isRecord(node)) return
    if (marked(node)) {
      out.push({ at, name })
      return
    }
    for (const [k, v] of Object.entries(node)) {
      if ((k === "properties" || k === "patternProperties" || k === "$defs") && isRecord(v))
        for (const [key, sub] of Object.entries(v))
          walk(sub, `${at}.${k}.${key}`, k === "$defs" ? key : join(name, key))
      else if (k === "items" || k === "contains") walk(v, `${at}.${k}`, `${name}[]`)
      else if (k === "additionalProperties") walk(v, `${at}.${k}`, join(name, "*"))
      else if (Array.isArray(v) && ["anyOf", "oneOf", "allOf", "prefixItems"].includes(k))
        v.forEach((b, i) => walk(b, `${at}.${k}.${i}`, k === "prefixItems" ? `${name}[${i}]` : name))
      else if (["if", "then", "else", "not"].includes(k)) walk(v, `${at}.${k}`, name)
    }
  }
  walk(schema, "", "")
  return out
}
