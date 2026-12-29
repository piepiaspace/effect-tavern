// JSON Schema read as data: a local `$ref` followed, a node's child schemas mapped, and a schema's references unfolded
// for a wire that takes none. Pure, no ai-sdk: the client reads state schemas with it.
type Node = Record<string, unknown>
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value)

export const SCHEMA_OMIT = Symbol("schema-omit")
/** The keywords that hold schemas: by name, in a list, or one. */
export const MAP_KEYS: ReadonlySet<string> = new Set(["properties", "patternProperties", "dependentSchemas"])
export const ARR_KEYS: ReadonlySet<string> = new Set(["anyOf", "oneOf", "allOf", "prefixItems"])
export const ONE_KEYS: ReadonlySet<string> = new Set([
  "items",
  "contains",
  "additionalProperties",
  "if",
  "then",
  "else",
  "not",
])
/** Schema keywords no schema of ours writes and an MCP server's may. */
const FOREIGN_KEYS = ["additionalItems", "propertyNames", "unevaluatedItems", "unevaluatedProperties"]

/** Resolve a local JSON Schema `$ref` (`#` or `#/...`, unescaping `~1`/`~0`) against `root`. */
export const resolveJsonRef = (
  root: Node,
  ref: string,
): { readonly tokens: readonly string[]; readonly target: Node | boolean } | undefined => {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined
  const tokens =
    ref === "#"
      ? []
      : ref
          .slice(2)
          .split("/")
          .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"))
  let target: unknown = root
  for (const token of tokens) {
    if (typeof target !== "object" || target === null || !Object.hasOwn(target, token)) return undefined
    target = (target as Node)[token]
  }
  return isNode(target) || typeof target === "boolean" ? { tokens, target } : undefined
}

/** Map child schema keywords of a raw JSON Schema node; returning `SCHEMA_OMIT` drops the entry. */
export const mapSchemaChildren = (
  node: Node,
  visit: (child: unknown, key: string, subKey?: string | number) => unknown,
  includeDefs = false,
): Node => {
  const out: Node = {}
  for (const [k, v] of Object.entries(node)) {
    if ((MAP_KEYS.has(k) || (includeDefs && (k === "$defs" || k === "definitions"))) && isNode(v)) {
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

/** The JSON types a schema admits, read through its unions and references; undefined: any, or it does not say. */
const typesOf = (root: Node, node: unknown, seen: ReadonlySet<string> = new Set()): ReadonlySet<string> | undefined => {
  if (!isNode(node)) return undefined
  if (typeof node.type === "string") return new Set([node.type])
  if (Array.isArray(node.type)) return new Set(node.type as string[])
  if (typeof node.$ref === "string") {
    if (seen.has(node.$ref)) return new Set() // round again: nothing the other branches do not say
    return typesOf(root, resolveJsonRef(root, node.$ref)?.target, new Set([...seen, node.$ref]))
  }
  const branches = [node.anyOf, node.oneOf].find(Array.isArray) as unknown[] | undefined
  if (!branches) return undefined
  const all = branches.map((branch) => typesOf(root, branch, seen))
  return all.includes(undefined) ? undefined : new Set(all.flatMap((types) => [...types!]))
}

/** What stands where a schema would unfold into itself again: its types, told in words to go on as before. A vendor
 *  asks a type of a property even here, and an array's items beside it. */
const again = (root: Node, target: Node): Node => {
  const types = [...(typesOf(root, target) ?? [])].map((type) => (type === "array" ? { type, items: {} } : { type }))
  return {
    ...(types.length === 1 ? types[0] : types.length ? { anyOf: types } : {}),
    description: "Repeat the enclosing schema here.",
  }
}

/** The schema with no `$ref` left in it: each reference stands as what it names, and the one that would unfold into
 *  itself is cut there (`again`). What is cut admits more than the original, so whoever reads the answer decodes it with
 *  that one. A reference that leads nowhere constrains nothing. */
export const inlineRefs = (schema: Node): Node => {
  const visit = (node: unknown, path: ReadonlySet<string>): unknown => {
    if (Array.isArray(node)) return node.map((item) => visit(item, path)) // draft-07 writes a tuple's `items` as a list
    if (!isNode(node)) return node
    const { $ref, $defs: _defs, definitions: _definitions, ...rest } = node
    const siblings = mapSchemaChildren(rest, (child) => visit(child, path))
    for (const key of FOREIGN_KEYS) if (Object.hasOwn(rest, key)) siblings[key] = visit(rest[key], path)
    if (typeof $ref !== "string") return siblings
    const target = resolveJsonRef(schema, $ref)?.target
    if (target === false) return { not: {}, ...siblings }
    if (!isNode(target)) return siblings
    if (path.has($ref)) return { ...again(schema, target), ...siblings }
    return { ...(visit(target, new Set([...path, $ref])) as Node), ...siblings }
  }
  return visit(schema, new Set(["#"])) as Node
}
