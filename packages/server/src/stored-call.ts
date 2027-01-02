// The persisted value of a Call is its JSON projection, as on the Inspector wire.
import { hashBytes, wellFormedText, ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import type { Schema } from "effect"
import type { Call, FiledCall } from "@effect-tavern/runtime/src/session.ts"
import { decodeStoredCall, setField } from "./inspect/stored-text.ts"

const MIN_BLOB_BYTES = 128
const DEFAULT_MAX_STRINGS = 2048
const DEFAULT_MAX_ENTRIES = 2048
const utf8 = new TextEncoder()
const hasBunCrypto = typeof Bun !== "undefined" && typeof Bun.CryptoHasher === "function"
const hashUtf8Bytes = (bytes: Uint8Array): ObjectId =>
  hasBunCrypto
    ? ObjectId.make(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), { disableChecks: true })
    : hashBytes(bytes)
const isRecord = (v: unknown): v is Schema.JsonObject => v !== null && typeof v === "object" && !Array.isArray(v)
function toJsonValue(v: unknown): unknown {
  if (v !== null && typeof v === "object" && typeof (v as { toJSON?: unknown }).toJSON === "function")
    return (v as { toJSON: () => unknown }).toJSON()
  return v
}

type DehydratedText = string | { readonly $text: ObjectId }

interface CachedEntry {
  readonly value: DehydratedText
  readonly objects: readonly (readonly [ObjectId, string])[]
}

class BoundedMap<K, V> {
  readonly #map = new Map<K, V>()
  readonly #max: number

  constructor(max: number) {
    this.#max = max
  }

  get size(): number {
    return this.#map.size
  }

  get(key: K): V | undefined {
    return this.#map.get(key)
  }

  set(key: K, value: V): void {
    if (this.#max <= 0) return
    if (!this.#map.has(key) && this.#map.size >= this.#max) {
      const oldest = this.#map.keys().next().value
      if (oldest !== undefined) this.#map.delete(oldest)
    }
    this.#map.set(key, value)
  }
}

export interface DehydrateCache {
  readonly strings: {
    get(key: string): ObjectId | undefined
    set(key: string, value: ObjectId): void
    readonly size: number
  }
  readonly entries: {
    get(key: string): CachedEntry | undefined
    set(key: string, value: CachedEntry): void
    readonly size: number
  }
}

/** Bounded per-story memoization for string blob hashes (>= MIN_BLOB_BYTES) and dehydrated msgs/trace entries. */
export function createDehydrateCache(options?: {
  readonly maxStrings?: number
  readonly maxEntries?: number
}): DehydrateCache {
  return {
    strings: new BoundedMap<string, ObjectId>(options?.maxStrings ?? DEFAULT_MAX_STRINGS),
    entries: new BoundedMap<string, CachedEntry>(options?.maxEntries ?? DEFAULT_MAX_ENTRIES),
  }
}

export function dehydrateCall(call: FiledCall, cache?: DehydrateCache) {
  const objects = new Map<ObjectId, string>()
  const text = (s: string, target: Map<ObjectId, string> = objects): DehydratedText => {
    // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes.
    if (s.length * 3 < MIN_BLOB_BYTES) return s
    const cached = cache?.strings.get(s)
    if (cached !== undefined) {
      target.set(cached, s)
      return { $text: cached }
    }
    // A lone surrogate would be replaced by U+FFFD during UTF-8 encoding.
    if (!wellFormedText(s)) return s
    const bytes = utf8.encode(s)
    if (bytes.length < MIN_BLOB_BYTES) return s
    const id = hashUtf8Bytes(bytes)
    cache?.strings.set(s, id)
    target.set(id, s)
    return { $text: id }
  }
  const slices = (
    description: string,
    sections: NonNullable<Call["wrap"]>["sections"],
    target: Map<ObjectId, string>,
  ) => {
    const parts: DehydratedText[] = []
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
      if (cursor < start) parts.push(text(description.slice(cursor, start), target))
      parts.push(text(description.slice(start, end), target))
      cursor = end
    }
    if (cursor < description.length) parts.push(text(description.slice(cursor), target))
    return { $slices: parts }
  }
  const dehydrateEntry = (item: unknown): DehydratedText => {
    const wrap = "wrap" in call ? call.wrap : undefined
    if (!cache || (wrap !== undefined && "tool" in call && item === (call.tool as unknown)))
      return text(JSON.stringify(encode(item)) ?? "null")
    let rawKey: string
    try {
      rawKey = JSON.stringify(item) ?? "null"
    } catch {
      return text(JSON.stringify(encode(item)) ?? "null")
    }
    const cached = cache.entries.get(rawKey)
    if (cached !== undefined) {
      for (const [id, body] of cached.objects) objects.set(id, body)
      return typeof cached.value === "string" ? cached.value : { $text: cached.value.$text }
    }
    const entryObjects = new Map<ObjectId, string>()
    const value = text(JSON.stringify(encode(item, false, entryObjects)) ?? "null", entryObjects)
    const entryPairs = [...entryObjects]
    cache.entries.set(rawKey, { value, objects: entryPairs })
    for (const [id, body] of entryPairs) objects.set(id, body)
    return typeof value === "string" ? value : { $text: value.$text }
  }
  function encode(raw: unknown, root = false, target: Map<ObjectId, string> = objects): Schema.Json {
    const value = toJsonValue(raw)
    if (typeof value === "string") return text(value, target)
    if (typeof value === "number") return Number.isFinite(value) ? value : null
    if (typeof value === "boolean" || value === null) return value
    if (Array.isArray(value)) {
      const out: Schema.Json[] = []
      for (let i = 0; i < value.length; i++) {
        const item = toJsonValue(value[i])
        out.push(
          item === undefined || typeof item === "function" || typeof item === "symbol"
            ? null
            : encode(item, false, target),
        )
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
        setField(fields, key, v.map(dehydrateEntry))
        continue
      }
      setField(
        fields,
        key,
        isTool && key === "description" && typeof v === "string" && wrap
          ? slices(v, wrap.sections, target)
          : encode(v, false, target),
      )
    }
    return escaped ? { $esc: fields } : fields
  }
  const envelope = { $v: 1, call: encode(call, true) } as const
  return { envelope, objects }
}

/** Both SQL read paths supply the dictionary fetched for the selected rows. */
export const hydrateCall = (row: Schema.Json, objects: ReadonlyMap<ObjectId, string>): Schema.JsonObject =>
  decodeStoredCall(row, (hash) => {
    const body = objects.get(ObjectId.make(hash, { disableChecks: true }))
    if (body === undefined) throw new Error(`Missing stored text ${hash}`)
    return body
  }) as Schema.JsonObject
