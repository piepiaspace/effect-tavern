const canonicalize = (raw: unknown, key: string, seen: Set<object>): string | undefined => {
  let value = raw
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    value = (value as { toJSON: (k: string) => unknown }).toJSON(key)
  }
  if (value === null) return "null"
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return undefined
  if (typeof value === "bigint") throw new TypeError("Do not know how to serialize a BigInt")
  if (value instanceof Number) return Number.isFinite(Number(value)) ? String(Number(value)) : "null"
  if (value instanceof String) return JSON.stringify(String(value))
  if (value instanceof Boolean) return value.valueOf() ? "true" : "false"
  const obj = value as Record<string, unknown>
  if (seen.has(obj)) throw new TypeError("Converting circular structure to JSON")
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      let out = "["
      for (let i = 0; i < obj.length; i++) {
        if (i > 0) out += ","
        out += canonicalize(obj[i], String(i), seen) ?? "null"
      }
      return out + "]"
    }
    const keys = Object.keys(obj).sort()
    let out = "{"
    let first = true
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      const v = canonicalize(obj[k], k, seen)
      if (v === undefined) continue
      if (!first) out += ","
      first = false
      out += JSON.stringify(k) + ":" + v
    }
    return out + "}"
  } finally {
    seen.delete(obj)
  }
}

/** Sort the actual JSON projection SQLite would store, including omitted properties and array holes. */
export function canonicalJson(value: unknown): string {
  const out = canonicalize(value, "", new Set())
  if (out === undefined) throw new TypeError("Expected a JSON value")
  return out
}
