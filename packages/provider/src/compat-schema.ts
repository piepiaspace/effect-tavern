type JsonSchemaObj = Record<string, unknown>

const isRecord = (v: unknown): v is JsonSchemaObj => typeof v === "object" && v !== null && !Array.isArray(v)

const resolveRef = (s: JsonSchemaObj, root: JsonSchemaObj, seen = new Set<string>()): JsonSchemaObj => {
  if (typeof s.$ref !== "string" || seen.has(s.$ref)) return s
  const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(s.$ref)
  if (!m) return s
  const defs = root[m[1]]
  if (!isRecord(defs)) return s
  const key = m[2].replace(/~1/g, "/").replace(/~0/g, "~")
  const target = defs[key]
  if (!isRecord(target)) return s
  seen.add(s.$ref)
  return resolveRef(target, root, seen)
}

const mergeAllOfObject = (schema: JsonSchemaObj, root: JsonSchemaObj): JsonSchemaObj => {
  const branches = Array.isArray(schema.allOf) ? schema.allOf : []
  const properties: JsonSchemaObj = isRecord(schema.properties) ? { ...schema.properties } : {}
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : [])
  for (const raw of branches) {
    if (!isRecord(raw)) continue
    const branch = resolveRef(raw, root)
    if (isRecord(branch.properties)) Object.assign(properties, branch.properties)
    if (Array.isArray(branch.required)) {
      for (const key of branch.required) if (typeof key === "string") required.add(key)
    }
  }
  return { ...schema, properties, required: [...required] }
}

const allowsNull = (s: unknown, root?: JsonSchemaObj): boolean => {
  if (!isRecord(s)) return false
  const node = root ? resolveRef(s, root) : s
  if (node.const !== undefined && node.const !== null) return false
  if (Array.isArray(node.enum) && !node.enum.includes(null)) return false
  if (node.type !== undefined && node.type !== "null" && !(Array.isArray(node.type) && node.type.includes("null")))
    return false
  if (Array.isArray(node.allOf) && !node.allOf.every((b) => allowsNull(b, root))) return false
  if (Array.isArray(node.anyOf) && !node.anyOf.some((branch) => allowsNull(branch, root))) return false
  if (Array.isArray(node.oneOf) && node.oneOf.filter((branch) => allowsNull(branch, root)).length !== 1) return false
  if (node.not !== undefined && allowsNull(node.not, root)) return false
  return true
}

const wrapNullableOptional = (child: unknown): JsonSchemaObj => ({
  anyOf: [
    {
      type: "object",
      properties: { value: child },
      required: ["value"],
      additionalProperties: false,
    },
    { type: "null" },
  ],
})

const scoreObjectBranch = (val: Record<string, unknown>, branch: JsonSchemaObj): number => {
  const props = isRecord(branch.properties) ? branch.properties : undefined
  if (!props) return -1
  let score = 0
  const req = Array.isArray(branch.required) ? (branch.required as string[]) : []
  for (const r of req) {
    if (Object.hasOwn(val, r)) score += 2
    else score -= 3
  }
  for (const [k, v] of Object.entries(val)) {
    const p = props[k]
    if (!isRecord(p)) {
      if (branch.additionalProperties === false) score -= 4
      continue
    }
    score += 1
    if (p.const !== undefined) score += p.const === v ? 10 : -10
    else if (Array.isArray(p.enum)) score += p.enum.includes(v) ? 6 : -6
  }
  return score
}

/** OpenAI-compatible gateways often enforce strict JSON Schema (`required` must list every key in `properties`)
 *  even when `strict: false`. Convert optional properties into nullable required properties on the wire; when an
 *  optional property already allows `null`, wrap it as `{ value: T | null } | null` so wire `null` uniquely means
 *  "omitted" while `{ value: null }` preserves an explicit `null` assignment. */
export const requireAllProperties = (schema: JsonSchemaObj): JsonSchemaObj => {
  const walk = (node: unknown): unknown => {
    if (!isRecord(node)) return node
    const out: JsonSchemaObj = { ...node }
    if (isRecord(node.properties)) {
      const origReq = new Set(Array.isArray(node.required) ? (node.required as string[]) : [])
      const props: JsonSchemaObj = {}
      const keys = Object.keys(node.properties)
      for (const k of keys) {
        const origChild = node.properties[k]
        const child = walk(origChild)
        if (origReq.has(k)) {
          props[k] = child
        } else if (allowsNull(origChild, schema)) {
          props[k] = wrapNullableOptional(child)
        } else {
          props[k] = { anyOf: [child, { type: "null" }] }
        }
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

/** Inverse of `requireAllProperties` on parsed output: drops `null` on originally-optional keys and unwraps
 *  `{ value }` envelopes on originally optional+nullable keys so Effect Schema decoding sees omitted keys vs
 *  explicit `null` values accurately. */
export const stripSyntheticNulls = (value: unknown, origSchema: JsonSchemaObj): unknown => {
  const walk = (val: unknown, rawNode: unknown): unknown => {
    if (val === null || val === undefined || !isRecord(rawNode)) return val
    const node = resolveRef(rawNode, origSchema)
    if (Array.isArray(val)) {
      const tupleItems = node.items
      if (Array.isArray(tupleItems)) return val.map((item, i) => walk(item, tupleItems[i]))
      if (Array.isArray(node.prefixItems))
        return val.map((item, i) =>
          walk(item, i < (node.prefixItems as unknown[]).length ? (node.prefixItems as unknown[])[i] : node.items),
        )
      if (isRecord(node.items)) return val.map((item) => walk(item, node.items))
      return val
    }
    if (isRecord(val)) {
      let effective = node
      if (!isRecord(effective.properties)) {
        let bestBranch: JsonSchemaObj | undefined
        let bestScore = Number.NEGATIVE_INFINITY
        for (const k of ["anyOf", "oneOf"] as const) {
          if (Array.isArray(effective[k])) {
            for (const raw of effective[k] as unknown[]) {
              const b = isRecord(raw) ? resolveRef(raw, origSchema) : raw
              if (!isRecord(b) || !isRecord(b.properties)) continue
              const s = scoreObjectBranch(val, b)
              if (s > bestScore) {
                bestScore = s
                bestBranch = b
              }
            }
          }
        }
        if (bestBranch) effective = bestBranch
      }
      if (Array.isArray(effective.allOf)) effective = mergeAllOfObject(effective, origSchema)
      if (isRecord(effective.properties)) {
        const origReq = new Set(Array.isArray(effective.required) ? (effective.required as string[]) : [])
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(val)) {
          const propSchema = effective.properties[k]
          if (propSchema !== undefined) {
            const resolvedProp = isRecord(propSchema) ? resolveRef(propSchema, origSchema) : propSchema
            const optional = !origReq.has(k)
            if (optional && v === null) continue
            if (
              optional &&
              allowsNull(resolvedProp, origSchema) &&
              isRecord(v) &&
              Object.hasOwn(v, "value") &&
              Object.keys(v).length === 1
            ) {
              out[k] = v.value === null ? null : walk(v.value, resolvedProp)
              continue
            }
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
  const strictByTarget = new Map<string, Record<string, unknown>>()
  return {
    ...base,
    "~standard": {
      ...base["~standard"],
      validate: (value: unknown) => base["~standard"].validate(stripSyntheticNulls(value, orig)),
      jsonSchema: {
        ...base["~standard"].jsonSchema,
        input: (opts) => {
          let hit = strictByTarget.get(opts.target)
          if (!hit) {
            const raw = opts.target === "draft-07" ? orig : base["~standard"].jsonSchema.input(opts)
            hit = requireAllProperties(raw)
            strictByTarget.set(opts.target, hit)
          }
          return hit
        },
      },
    },
  }
}
