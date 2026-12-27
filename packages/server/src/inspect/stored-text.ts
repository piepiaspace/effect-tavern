// How a stored call names its long texts (stored-call.ts `dehydrateCall` writes them): `{$text: hash}` for one kept in
// `blob`, `{$slices: [...]}` for one kept in pieces, `{$esc: {...}}` around an object that has such a key of its own.
// The library reads its calls back through this same decoder; `resolve` says what a hash stands for, or throws.
import { isObj, type Obj } from "./raw.ts"

const only = (o: Obj, count: number): boolean => Object.keys(o).length === count

const isHash = (s: string): boolean => /^[0-9a-f]{64}$/.test(s)

export function setField(obj: Obj, key: string, value: unknown): void {
  if (key === "__proto__")
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
  else obj[key] = value
}

const textRefHash = (v: unknown): string | undefined => {
  if (!isObj(v) || !only(v, 1)) return undefined
  const hash = v["$text"]
  return typeof hash === "string" && isHash(hash) ? hash : undefined
}

function resolveText(ref: unknown, resolve: (hash: string) => string): string {
  if (typeof ref === "string") return ref
  const hash = textRefHash(ref)
  if (hash !== undefined) return resolve(hash)
  throw new Error("Invalid stored text reference")
}

function decodeFields(obj: Obj, resolve: (hash: string) => string, root = false): Obj {
  const out: Obj = {}
  for (const key of Object.keys(obj)) {
    const value = obj[key]
    if (root && (key === "msgs" || key === "trace") && Array.isArray(value)) {
      const items: unknown[] = []
      for (const item of value as unknown[]) {
        if (typeof item === "string") items.push(decode(JSON.parse(item), resolve))
        else {
          const hash = textRefHash(item)
          if (hash !== undefined) items.push(decode(JSON.parse(resolve(hash)), resolve))
          else items.push(decode(item, resolve))
        }
      }
      setField(out, key, items)
    } else setField(out, key, decode(value, resolve))
  }
  return out
}

function decode(value: unknown, resolve: (hash: string) => string, root = false): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (const item of value as unknown[]) out.push(decode(item, resolve))
    return out
  }
  if (!isObj(value)) return value
  if (Object.hasOwn(value, "$text")) return resolveText(value, resolve)
  if (Object.hasOwn(value, "$slices")) {
    const parts = value["$slices"]
    if (!Array.isArray(parts) || !only(value, 1)) throw new Error("Invalid stored text slices")
    let text = ""
    for (const part of parts as unknown[]) text += resolveText(part, resolve)
    return text
  }
  if (Object.hasOwn(value, "$esc")) {
    const inner = value["$esc"]
    if (!isObj(inner) || !only(value, 1)) throw new Error("Invalid escaped object")
    return decodeFields(inner, resolve)
  }
  return decodeFields(value, resolve, root)
}

/** A row of `call`: the envelope, or a call stored before there was one, as it stands. */
export function decodeStoredCall(row: unknown, resolve: (hash: string) => string): Obj {
  if (!isObj(row)) throw new Error("Invalid stored call envelope")
  if (!Object.hasOwn(row, "$v") && row["kind"] === "call") return row
  const inner = row["call"]
  if (row["$v"] !== 1 || !isObj(inner) || !only(row, 2)) throw new Error("Invalid stored call envelope")
  const call = decode(inner, resolve, true)
  if (!isObj(call) || call["kind"] !== "call") throw new Error("Invalid stored call root")
  return call
}
