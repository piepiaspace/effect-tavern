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

/** A mark of `"x-authority": "logic"` where it is written, the outermost of a subtree, as the state reaches it. */
export interface LogicMark {
  /** Its place in the schema (`.properties.boss.anyOf.0.properties.hp`; inside a definition, the definition's). */
  readonly at: string
  /** The field as an author names it (`boss.hp`, `enemies[].hp`, `counters.*`). */
  readonly name: string
  /** Listed in its object's `required`. */
  readonly required: boolean
  readonly default: boolean
  /** Its object may come into being after the start by a writer other than card.logic: it lies in a union's branch, an
   *  optional property, a list's items or a map's values, at any depth. */
  readonly creatable: boolean
  /** It lies in a list's items. */
  readonly inList: boolean
}

/** Every mark of `"x-authority": "logic"` in a schema, walked from the root through `$ref` (a definition reached from
 *  several places is one mark, each flag held when any place holds it). */
export const logicMarks = (schema: Record<string, unknown>): LogicMark[] => {
  const defs = isRecord(schema.$defs) ? schema.$defs : {}
  const out = new Map<string, LogicMark>()
  const join = (name: string, key: string) => (name ? `${name}.${key}` : key)
  interface Where {
    readonly creatable: boolean // the object walked may come into being
    readonly inList: boolean
  }
  const walk = (
    node: unknown,
    at: string,
    name: string,
    where: Where,
    slot: Where & { required: boolean },
    seen: ReadonlySet<string>,
  ) => {
    if (!isRecord(node)) return
    if (marked(node)) {
      const had = out.get(at)
      out.set(at, {
        at,
        name: had?.name ?? name,
        required: !!had?.required || slot.required,
        default: Object.hasOwn(node, "default"),
        creatable: !!had?.creatable || slot.creatable,
        inList: !!had?.inList || slot.inList,
      })
      return
    }
    const ref = typeof node.$ref === "string" && node.$ref.startsWith("#/$defs/") ? node.$ref.slice(8) : undefined
    if (ref !== undefined && !seen.has(ref))
      walk(defs[ref], `.$defs.${ref}`, name, where, slot, new Set([...seen, ref]))
    const required = Array.isArray(node.required) ? node.required : []
    const entry = (sub: unknown, path: string, as: string, list: boolean) => {
      const inside = { creatable: true, inList: where.inList || list }
      walk(sub, path, as, inside, { ...inside, required: false }, seen)
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "properties" && isRecord(v))
        for (const [key, sub] of Object.entries(v)) {
          const req = required.includes(key)
          const inside = { creatable: where.creatable || !req, inList: where.inList }
          walk(sub, `${at}.${k}.${key}`, join(name, key), inside, { ...where, required: req }, seen)
        }
      else if (k === "patternProperties" && isRecord(v))
        for (const [key, sub] of Object.entries(v)) entry(sub, `${at}.${k}.${key}`, join(name, "*"), false)
      else if (k === "additionalProperties") entry(v, `${at}.${k}`, join(name, "*"), false)
      else if (k === "items" || k === "contains") entry(v, `${at}.${k}`, `${name}[]`, true)
      else if (k === "prefixItems" && Array.isArray(v))
        v.forEach((b, i) => entry(b, `${at}.${k}.${i}`, `${name}[${i}]`, true))
      else if ((k === "anyOf" || k === "oneOf") && Array.isArray(v)) {
        const inside = { ...where, creatable: where.creatable || v.length > 1 }
        v.forEach((b, i) => walk(b, `${at}.${k}.${i}`, name, inside, slot, seen))
      } else if (k === "allOf" && Array.isArray(v))
        v.forEach((b, i) => walk(b, `${at}.${k}.${i}`, name, where, slot, seen))
      else if (["if", "then", "else", "not"].includes(k)) walk(v, `${at}.${k}`, name, where, slot, seen)
    }
  }
  walk(
    schema,
    "",
    "",
    { creatable: false, inList: false },
    { creatable: false, inList: false, required: true },
    new Set(),
  )
  return [...out.values()]
}
