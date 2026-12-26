// The persisted value of a Call is its JSON projection, as on the Inspector wire.
import { hashBytes, wellFormedText, ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import type { Schema } from "effect"
import type { Call, FiledCall } from "@effect-tavern/runtime/src/session.ts"

const MIN_BLOB_BYTES = 128
const OBJECT_ID_RE = /^[0-9a-f]{64}$/
const utf8 = new TextEncoder()
const hasBunCrypto = typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function"
const hashUtf8Bytes = (bytes: Uint8Array): ObjectId =>
  hasBunCrypto
    ? ObjectId.make(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), { disableChecks: true })
    : hashBytes(bytes)
const isRecord = (v: unknown): v is Schema.JsonObject => v !== null && typeof v === "object" && !Array.isArray(v)
const hasExactKeys = (obj: Schema.JsonObject, count: number): boolean => {
  let n = 0
  for (const key in obj) if (Object.hasOwn(obj, key) && ++n > count) return false
  return n === count
}
const isTextRef = (v: Schema.Json): v is { readonly $text: string } =>
  isRecord(v) && typeof v.$text === "string" && OBJECT_ID_RE.test(v.$text) && hasExactKeys(v, 1)
const isSlices = (v: Schema.Json): v is { readonly $slices: readonly Schema.Json[] } =>
  isRecord(v) && Array.isArray(v.$slices) && hasExactKeys(v, 1)
const isEscaped = (v: Schema.Json): v is { readonly $esc: Schema.JsonObject } =>
  isRecord(v) && isRecord(v.$esc) && hasExactKeys(v, 1)
const isStoredCall = (v: Schema.Json): v is { readonly $v: 1; readonly call: Schema.JsonObject } =>
  isRecord(v) && v.$v === 1 && isRecord(v.call) && hasExactKeys(v, 2)

function setField(obj: Record<string, Schema.Json>, key: string, value: Schema.Json) {
  if (key === "__proto__")
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
  else obj[key] = value
}

function toJsonValue(v: unknown): unknown {
  if (v !== null && typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function")
    return (v as { toJSON: () => unknown }).toJSON()
  return v
}

export function dehydrateCall(call: FiledCall) {
  const objects = new Map<ObjectId, string>()
  const text = (s: string): string | { readonly $text: ObjectId } => {
    // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes.
    if (s.length * 3 < MIN_BLOB_BYTES) return s
    // A lone surrogate would be replaced by U+FFFD during UTF-8 encoding.
    if (!wellFormedText(s)) return s
    const bytes = utf8.encode(s)
    if (bytes.length < MIN_BLOB_BYTES) return s
    const id = hashUtf8Bytes(bytes)
    objects.set(id, s)
    return { $text: id }
  }
  const slices = (description: string, sections: NonNullable<Call["wrap"]>["sections"]) => {
    const parts: (string | { readonly $text: ObjectId })[] = []
    let cursor = 0
    for (const {
      body: { start, end },
    } of sections) {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < cursor ||
        end < start ||
        end > description.length
      )
        throw new Error("Invalid wrap body range")
      if (cursor < start) parts.push(text(description.slice(cursor, start)))
      parts.push(text(description.slice(start, end)))
      cursor = end
    }
    if (cursor < description.length) parts.push(text(description.slice(cursor)))
    return { $slices: parts }
  }
  function encode(raw: unknown, root = false): Schema.Json {
    const value = toJsonValue(raw)
    if (typeof value === "string") return text(value)
    if (typeof value === "number") return Number.isFinite(value) ? value : null
    if (typeof value === "boolean" || value === null) return value
    if (Array.isArray(value)) {
      const out: Schema.Json[] = []
      for (let i = 0; i < value.length; i++) {
        const item = toJsonValue(value[i])
        out.push(item === undefined || typeof item === "function" || typeof item === "symbol" ? null : encode(item))
      }
      return out
    }
    if (!isRecord(value)) return null
    const fields: Record<string, Schema.Json> = {}
    let escaped = false
    const wrap = "wrap" in call ? call.wrap : undefined
    const isTool = "tool" in call && value === (call.tool as unknown) && wrap !== undefined
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      const v = toJsonValue(value[key])
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue
      if (key === "$text" || key === "$esc" || key === "$slices") escaped = true
      if (root && (key === "msgs" || key === "trace") && Array.isArray(v)) {
        // Later requests repeat the same message and trace prefix. Intern each entry so the wire stays complete without
        // storing or crossing that prefix again in every call row.
        setField(
          fields,
          key,
          v.map((item) => text(JSON.stringify(encode(item)) ?? "null")),
        )
        continue
      }
      setField(
        fields,
        key,
        isTool && key === "description" && typeof v === "string" && wrap ? slices(v, wrap.sections) : encode(v),
      )
    }
    return escaped ? { $esc: fields } : fields
  }
  const envelope = { $v: 1, call: encode(call, true) } as const
  return { envelope, objects }
}

/** Both SQL read paths supply the dictionary fetched for the selected rows. */
export function hydrateCall(row: Schema.Json, objects: ReadonlyMap<ObjectId, string>): Schema.JsonObject {
  if (!isRecord(row)) throw new Error("Invalid stored call envelope")
  if (!Object.hasOwn(row, "$v") && row.kind === "call") return row
  if (!isStoredCall(row)) throw new Error("Invalid stored call envelope")
  function resolve(ref: Schema.Json): string {
    if (typeof ref === "string") return ref
    if (!isTextRef(ref)) throw new Error("Invalid stored text reference")
    const body = objects.get(ObjectId.make(ref.$text, { disableChecks: true }))
    if (body === undefined) throw new Error(`Missing stored text ${ref.$text}`)
    return body
  }
  function decodeObject(obj: Schema.JsonObject, root = false): Schema.JsonObject {
    const out: Record<string, Schema.Json> = {}
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue
      const value = obj[key]
      if (root && (key === "msgs" || key === "trace") && Array.isArray(value)) {
        setField(
          out,
          key,
          value.map((item) => {
            if (typeof item === "string") return decode(JSON.parse(item) as Schema.Json)
            if (isTextRef(item)) return decode(JSON.parse(resolve(item)) as Schema.Json)
            return decode(item)
          }),
        )
      } else setField(out, key, decode(value))
    }
    return out
  }
  function decode(value: Schema.Json, root = false): Schema.Json {
    if (Array.isArray(value)) {
      const out: Schema.Json[] = []
      for (let i = 0; i < value.length; i++) out.push(decode(value[i]))
      return out
    }
    if (!isRecord(value)) return value
    if (Object.hasOwn(value, "$text")) return resolve(value)
    if (Object.hasOwn(value, "$slices")) {
      if (!isSlices(value)) throw new Error("Invalid stored text slices")
      return value.$slices.map(resolve).join("")
    }
    if (Object.hasOwn(value, "$esc")) {
      if (!isEscaped(value)) throw new Error("Invalid escaped object")
      return decodeObject(value.$esc)
    }
    return decodeObject(value, root)
  }
  const call = decode(row.call, true)
  if (!isRecord(call) || call.kind !== "call") throw new Error("Invalid stored call root")
  return call
}
