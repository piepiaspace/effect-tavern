import { MISSING, pointerToTokens, resolvePointer } from "./state-meta.ts"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const SCHEMA_OMIT = Symbol("schema-omit")
const MAP_KEYS = new Set(["properties", "patternProperties", "dependentSchemas"])
const ARR_KEYS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"])
const ONE_KEYS = new Set(["items", "contains", "additionalProperties", "if", "then", "else", "not"])
const ITEM_KEYS = new Set(["items", "prefixItems", "contains"])

/** Resolve a local JSON Schema `$ref` (`#` or `#/...`, unescaping `~1`/`~0`) against `root`. */
export const resolveJsonRef = (
  root: Record<string, unknown>,
  ref: string,
): { readonly tokens: readonly string[]; readonly target: unknown } | undefined => {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined
  const tokens = pointerToTokens(ref.slice(1))
  const target = resolvePointer(root, tokens)
  return target !== MISSING && (isRecord(target) || typeof target === "boolean") ? { tokens, target } : undefined
}

/** Map child schema keywords of a raw JSON Schema node; returning `SCHEMA_OMIT` drops the entry. */
export const mapSchemaChildren = (
  node: Record<string, unknown>,
  visit: (child: unknown, key: string, subKey?: string | number) => unknown,
  includeDefs = false,
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node)) {
    if ((MAP_KEYS.has(k) || (includeDefs && (k === "$defs" || k === "definitions"))) && isRecord(v)) {
      out[k] = Object.fromEntries(
        Object.entries(v).flatMap(([pk, pv]) => {
          const next = visit(pv, k, pk)
          return next === SCHEMA_OMIT ? [] : [[pk, next]]
        }),
      )
    } else if (ARR_KEYS.has(k) && Array.isArray(v)) {
      out[k] = v.flatMap((item, i) => {
        const next = visit(item, k, i)
        return next === SCHEMA_OMIT ? [] : [next]
      })
    } else if (ONE_KEYS.has(k)) {
      const next = visit(v, k)
      if (next !== SCHEMA_OMIT) out[k] = next
    } else out[k] = v
  }
  return out
}

/** Gemini and some Chat Completions gateways reject recursive tool parameters. Describe the first
 * occurrence in full and leave recursive children to the operation's original decoder. */
export const inlineToolRefs = (schema: Record<string, unknown>): Record<string, unknown> => {
  if (!schema.$defs && !schema.definitions) return schema
  const visit = (node: unknown, path: Set<string>): unknown => {
    if (!isRecord(node)) return node
    const { $ref, $defs: _defs, definitions: _definitions, ...rest } = node
    const siblings = mapSchemaChildren(rest, (child) => visit(child, path))
    if (typeof $ref !== "string") return siblings
    const target = resolveJsonRef(schema, $ref)?.target
    if (!isRecord(target)) return { ...siblings, $ref }
    if (path.has($ref)) {
      // Cond is a union of objects. Gemini requires a concrete type even at this recursive edge.
      const objects =
        Array.isArray(target.anyOf) && target.anyOf.every((branch) => isRecord(branch) && branch.type === "object")
      return { type: objects ? "object" : target.type, description: "Repeat the enclosing schema here.", ...siblings }
    }
    return { ...(visit(target, new Set([...path, $ref])) as Record<string, unknown>), ...siblings }
  }
  return visit(schema, new Set()) as Record<string, unknown>
}

const eachSchemaChild = (
  node: Record<string, unknown>,
  visit: (child: unknown, key: string, subKey?: string | number) => void,
): void => {
  for (const [k, v] of Object.entries(node)) {
    if (MAP_KEYS.has(k) && isRecord(v)) for (const [pk, pv] of Object.entries(v)) visit(pv, k, pk)
    else if (ARR_KEYS.has(k) && Array.isArray(v)) v.forEach((item, i) => visit(item, k, i))
    else if (ONE_KEYS.has(k)) visit(v, k)
  }
}

/** Object drafts merge recursively, while array items replace complete values. Specialize shared references
 * for each context so recursive definitions retain the appropriate required fields. */
export const partialJsonSchema = (schema: Record<string, unknown>): Record<string, unknown> => {
  const definitions: Record<string, unknown> = { ...(isRecord(schema.$defs) ? schema.$defs : {}) }
  const references = new Map<string, string>()

  const specialize = (ref: string, complete: boolean): string => {
    const resolved = resolveJsonRef(schema, ref)
    if (!resolved) return ref
    const cacheKey = `${complete}:${ref}`
    const existing = references.get(cacheKey)
    if (existing) return existing
    const base = `${complete ? "Full" : "Partial"}_${resolved.tokens.at(-1) ?? "Root"}`
    let name = base
    let suffix = 2
    while (Object.hasOwn(definitions, name)) name = `${base}_${suffix++}`
    const pointer = `#/$defs/${name.replace(/~/g, "~0").replace(/\//g, "~1")}`
    references.set(cacheKey, pointer)
    definitions[name] = true
    definitions[name] = walk(resolved.target, complete)
    return pointer
  }

  const walk = (node: unknown, complete: boolean): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item, complete))
    if (!isRecord(node)) return node
    const result = mapSchemaChildren(node, (child, k) => walk(child, complete || ITEM_KEYS.has(k)))
    if (!complete) delete result.required
    if (typeof result.$ref === "string") result.$ref = specialize(result.$ref, complete)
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
  const owned = (node: unknown, seen: ReadonlySet<string> = new Set()): boolean => {
    if (!isRecord(node)) return false
    if (marked(node)) return true
    if (typeof node.$ref === "string" && !seen.has(node.$ref)) {
      const resolved = resolveJsonRef(schema, node.$ref)
      if (resolved && owned(resolved.target, new Set([...seen, node.$ref]))) return true
    }
    if (owned(node.items, seen)) return true
    return UNIONS.some((k) => Array.isArray(node[k]) && node[k].length > 0 && node[k].every((b) => owned(b, seen)))
  }
  const walk = (node: unknown): unknown => {
    if (!isRecord(node)) return node
    const out = mapSchemaChildren(
      node,
      (child, k) => {
        if (k === "properties" || k === "anyOf" || k === "oneOf") return owned(child) ? SCHEMA_OMIT : walk(child)
        if (k === "additionalProperties" && owned(child)) return false
        return walk(child)
      },
      true,
    )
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
    if (typeof node.$ref === "string" && !seen.has(node.$ref)) {
      const resolved = resolveJsonRef(schema, node.$ref)
      if (resolved) {
        const refAt = resolved.tokens.length ? `.${resolved.tokens.join(".")}` : ""
        walk(resolved.target, refAt, name, where, slot, new Set([...seen, node.$ref]))
      }
    }
    const required = Array.isArray(node.required) ? node.required : []
    const entry = (sub: unknown, path: string, as: string, list: boolean) => {
      const inside = { creatable: true, inList: where.inList || list }
      walk(sub, path, as, inside, { ...inside, required: false }, seen)
    }
    eachSchemaChild(node, (sub, k, subKey) => {
      const path = subKey !== undefined ? `${at}.${k}.${subKey}` : `${at}.${k}`
      if (k === "properties") {
        const key = String(subKey)
        const req = required.includes(key)
        const inside = { creatable: where.creatable || !req, inList: where.inList }
        walk(sub, path, join(name, key), inside, { ...where, required: req }, seen)
      } else if (k === "patternProperties" || k === "additionalProperties") entry(sub, path, join(name, "*"), false)
      else if (k === "items" || k === "contains") entry(sub, path, `${name}[]`, true)
      else if (k === "prefixItems") entry(sub, path, `${name}[${subKey}]`, true)
      else if (k === "anyOf" || k === "oneOf") {
        const inside = { ...where, creatable: where.creatable || (node[k] as unknown[]).length > 1 }
        walk(sub, path, name, inside, slot, seen)
      } else if (k !== "dependentSchemas") walk(sub, path, name, where, slot, seen)
    })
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
