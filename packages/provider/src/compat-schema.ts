type JsonSchemaObj = Record<string, unknown>

const isRecord = (v: unknown): v is JsonSchemaObj => typeof v === "object" && v !== null && !Array.isArray(v)

const allowsNull = (s: unknown): boolean => {
  if (!isRecord(s)) return false
  if (s.type === "null") return true
  if (Array.isArray(s.type) && s.type.includes("null")) return true
  for (const key of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(s[key]) && s[key].some(allowsNull)) return true
  }
  if (Array.isArray(s.enum) && s.enum.includes(null)) return true
  return false
}

const resolveRef = (s: JsonSchemaObj, root: JsonSchemaObj): JsonSchemaObj => {
  if (typeof s.$ref !== "string") return s
  const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(s.$ref)
  if (!m) return s
  const defs = root[m[1]]
  if (!isRecord(defs)) return s
  const target = defs[m[2]]
  return isRecord(target) ? target : s
}

/** OpenAI-compatible gateways often enforce strict JSON Schema (`required` must list every key in `properties`)
 *  even when `strict: false`. Convert optional properties into nullable required properties on the wire. */
export const requireAllProperties = (schema: JsonSchemaObj): JsonSchemaObj => {
  const walk = (node: unknown): unknown => {
    if (!isRecord(node)) return node
    const out: JsonSchemaObj = { ...node }
    if (isRecord(node.properties)) {
      const origReq = new Set(Array.isArray(node.required) ? (node.required as string[]) : [])
      const props: JsonSchemaObj = {}
      const keys = Object.keys(node.properties)
      for (const k of keys) {
        const child = walk(node.properties[k])
        props[k] = origReq.has(k) || allowsNull(child) ? child : { anyOf: [child, { type: "null" }] }
      }
      out.properties = props
      out.required = keys
    }
    if (node.items !== undefined) {
      out.items = Array.isArray(node.items) ? node.items.map(walk) : walk(node.items)
    }
    if (Array.isArray(node.prefixItems)) out.prefixItems = node.prefixItems.map(walk)
    for (const k of ["anyOf", "oneOf", "allOf"] as const) {
      if (Array.isArray(node[k])) out[k] = node[k].map(walk)
    }
    if (isRecord(node.additionalProperties)) out.additionalProperties = walk(node.additionalProperties)
    for (const k of ["$defs", "definitions"] as const) {
      if (isRecord(node[k])) {
        const defs: JsonSchemaObj = {}
        for (const [dk, dv] of Object.entries(node[k])) defs[dk] = walk(dv)
        out[k] = defs
      }
    }
    return out
  }
  return walk(schema) as JsonSchemaObj
}

/** Inverse of `requireAllProperties` on parsed output: drops `null` on keys that were originally optional and
 *  non-nullable so Effect Schema decoding sees omitted optional keys instead of unexpected `null`. */
export const stripSyntheticNulls = (value: unknown, origSchema: JsonSchemaObj): unknown => {
  const walk = (val: unknown, rawNode: unknown): unknown => {
    if (val === null || val === undefined || !isRecord(rawNode)) return val
    const node = resolveRef(rawNode, origSchema)
    if (Array.isArray(val)) {
      if (isRecord(node.items)) return val.map((item) => walk(item, node.items))
      if (Array.isArray(node.prefixItems))
        return val.map((item, i) =>
          i < (node.prefixItems as unknown[]).length ? walk(item, (node.prefixItems as unknown[])[i]) : item,
        )
      return val
    }
    if (isRecord(val)) {
      let effective = node
      if (!isRecord(effective.properties)) {
        for (const k of ["anyOf", "oneOf"] as const) {
          if (Array.isArray(effective[k])) {
            const branch = (effective[k] as unknown[])
              .map((b) => (isRecord(b) ? resolveRef(b, origSchema) : b))
              .find((b) => isRecord(b) && isRecord(b.properties))
            if (isRecord(branch)) {
              effective = branch
              break
            }
          }
        }
      }
      if (isRecord(effective.properties)) {
        const origReq = new Set(Array.isArray(effective.required) ? (effective.required as string[]) : [])
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(val)) {
          const propSchema = effective.properties[k]
          if (propSchema !== undefined) {
            const resolvedProp = isRecord(propSchema) ? resolveRef(propSchema, origSchema) : propSchema
            if (v === null && !origReq.has(k) && !allowsNull(resolvedProp)) continue
            out[k] = walk(v, resolvedProp)
          } else if (isRecord(effective.additionalProperties)) {
            out[k] = walk(v, effective.additionalProperties)
          } else {
            out[k] = v
          }
        }
        return out
      }
      if (isRecord(effective.additionalProperties)) {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(val)) out[k] = walk(v, effective.additionalProperties)
        return out
      }
    }
    return val
  }
  return walk(value, origSchema)
}

interface StandardJsonSchemaLike<T = unknown> {
  readonly "~standard": {
    readonly validate: (value: unknown) => T
    readonly jsonSchema: {
      readonly input: (opts: { readonly target: string }) => Record<string, unknown>
    }
  }
}

export const compatStrictSchema = <S extends StandardJsonSchemaLike>(base: S): S => {
  const orig = base["~standard"].jsonSchema.input({ target: "draft-07" })
  return {
    ...base,
    "~standard": {
      ...base["~standard"],
      validate: (value: unknown) => base["~standard"].validate(stripSyntheticNulls(value, orig)),
      jsonSchema: {
        ...base["~standard"].jsonSchema,
        input: (opts) => requireAllProperties(base["~standard"].jsonSchema.input(opts)),
      },
    },
  }
}
