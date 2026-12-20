// The write side's record (M3): a write through the catalog names its target and the revision it was decided on, is
// refused when it would carry or clobber credential material, keeps the target's whole value before and after as content
// addresses in the blob store, and issues a receipt. Undoing a receipt is allowed only while the target still hashes to
// what the write left, so a later hand edit is never overwritten. What a target is (its value as a receipt addresses it)
// and how a write lands are writes.ts's; this module is the receipt itself, the diff a person reads off it, and the
// JSON Pointer paths both speak. Browser-safe.
import { Effect, Schema } from "effect"
import { CapabilityError, capabilityOf, type OpPath } from "../capabilities/env.ts"
import { ObjectId, StoryId } from "../ids.ts"
import { canonicalJson, hashUtf8 } from "../storage.ts"
import { Surface } from "./op.ts"
import { credentialOverlap } from "./untrusted.ts"

/** What a write may target. `routing` is the one row (its id `routing`); a `card` is written only by the player's hand
 *  opening a draft (drafts.ts); a provider's value is its face without its key, headers or proxy (writes.ts). */
export const TargetKind = Schema.Literals(["routing", "provider", "hat", "pack", "persona", "card"])
export type TargetKind = typeof TargetKind.Type
export const ROUTING_ID = "routing"
export const TargetRef = Schema.Struct({ kind: TargetKind, id: Schema.String.check(Schema.isMinLength(1)) })
export type TargetRef = typeof TargetRef.Type

export const MutationReceipt = Schema.Struct({
  id: Schema.String,
  /** The operation that wrote it (`config.apply`, `drafts.open`). */
  op: Schema.String,
  /** The writer's one-line reason, shown as it is on the confirmation and on the undo. */
  summary: Schema.String,
  targetKind: TargetKind,
  targetId: Schema.String,
  /** The target's whole value before and after, by `snapshotHash` (both kept in the blob store); `afterHash` is the
   *  target's revision the write left. */
  beforeHash: ObjectId,
  afterHash: ObjectId,
  /** Where the write came from, the conversation it was made in (none from MCP, the host's doors, the SDK) and the
   *  tool call that made it. */
  surface: Surface,
  conversation: Schema.optionalKey(StoryId),
  callId: Schema.optionalKey(Schema.String),
  createdAt: Schema.Int,
  undoneAt: Schema.optionalKey(Schema.Int),
})
export type MutationReceipt = typeof MutationReceipt.Type

/** A target's value as a receipt addresses it, and its revision on the catalog: its canonical JSON's hash, so key order
 *  never reads as a change. The blob store keeps the canonical JSON under the same address. */
export const snapshotHash = (value: Schema.Json): ObjectId => hashUtf8(canonicalJson(value))

export const ReceiptStanding = Schema.Literals(["undoable", "conflict", "undone"])
export type ReceiptStanding = typeof ReceiptStanding.Type

/** Whether a receipt can be undone now: `undoable` while the target still hashes to what the write left, `conflict`
 *  once something else changed it (or it is gone), `undone` when it already was. */
export const undoStanding = (receipt: MutationReceipt, current: Schema.Json | undefined): ReceiptStanding =>
  receipt.undoneAt !== undefined
    ? "undone"
    : current !== undefined && snapshotHash(current) === receipt.afterHash
      ? "undoable"
      : "conflict"

/** Refuse a write whose new value, or the value it replaces at the same place, holds credential material
 *  (untrusted.ts `credentialOverlap`): a key is never written by a model, never snapshotted into a receipt, and never
 *  replaced by its own mask on an undo. */
export const assertNoCredentialOverlap = (
  op: OpPath,
  write: Schema.Json,
  before: Schema.Json | undefined,
  fields = true,
): Effect.Effect<void, CapabilityError> => {
  const overlap = credentialOverlap(write, before, fields)
  return overlap.length
    ? Effect.fail(
        new CapabilityError({
          capability: capabilityOf(op),
          code: "denied",
          message: `${op}: the write touches credential material (${overlap.join(", ")}); keys are changed in Settings only`,
        }),
      )
    : Effect.void
}

// ── Paths and the diff ──────────────────────────────────────────────────────────────────────────────────────────────

/** A place in a JSON value as an RFC 6901 JSON Pointer (`/stages/narrate/model`, `/models/0/effort`); `""` is the
 *  whole value. In an array, a segment of digits is an index and any other names the one entry whose `id` it is
 *  (`/lore/harbour/text`), so a change lands on the entry it means however the entries before it are counted. */
export const JsonPointer = Schema.String.check(
  Schema.makeFilter((s: string) => s === "" || s.startsWith("/") || "a JSON Pointer: empty, or starting with /"),
)
export const pointerOf = (segments: readonly (string | number)[]): string =>
  segments.map((s) => `/${String(s).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")
export const segmentsOf = (pointer: string): string[] =>
  pointer === ""
    ? []
    : pointer
        .slice(1)
        .split("/")
        .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"))

type JsonObject = { readonly [k: string]: Schema.Json }
const isObject = (v: Schema.Json | undefined): v is JsonObject =>
  v !== null && typeof v === "object" && !Array.isArray(v)
const isIndex = (s: string) => /^(?:0|[1-9]\d*)$/.test(s)
/** The entry `seg` names in an array: its index, or the one entry whose `id` is `seg` (-1: none). */
const entryOf = (at: readonly (Schema.Json | undefined)[], seg: string): number =>
  isIndex(seg) ? Number(seg) : at.findIndex((e) => isObject(e) && e["id"] === seg)

/** The value at `pointer`; undefined when nothing is there. */
export const valueAt = (value: Schema.Json | undefined, pointer: string): Schema.Json | undefined => {
  let at = value
  for (const seg of segmentsOf(pointer)) {
    if (Array.isArray(at)) at = seg === "-" ? undefined : at[entryOf(at, seg)]
    else if (isObject(at)) at = Object.hasOwn(at, seg) ? at[seg] : undefined
    else return undefined
  }
  return at
}

/** A set addresses the snapshot as read. Group siblings by the actual key at each level, so an id and its index
 *  meet, and remove array entries only after their siblings have been edited. Appends take successive new slots. */
export const putAll = (
  value: Schema.Json | undefined,
  changes: readonly { path: string; to?: Schema.Json }[],
  invalid: (index: number, message: string) => void = (_, message) => {
    throw new RangeError(message)
  },
): Schema.Json | undefined => {
  const edits = changes.map(({ path, to }, index) => ({ path, to, index, parts: segmentsOf(path) }))
  const groupBy = <K>(entries: typeof edits, keyOf: (e: (typeof edits)[number]) => K | undefined) => {
    const groups = new Map<K, typeof edits>()
    for (const e of entries) {
      const key = keyOf(e)
      if (key === undefined) continue
      const siblings = groups.get(key)
      if (siblings) siblings.push(e)
      else groups.set(key, [e])
    }
    return groups
  }
  const go = (at: Schema.Json | undefined, group: typeof edits, path: (string | number)[]): Schema.Json | undefined => {
    const depth = path.length
    const leaf = group.find((e) => e.parts.length === depth)
    if (leaf) {
      if (group.length === 1) return leaf.to
      const place = pointerOf(path) || "the whole value"
      const inner = group.find((e) => e.parts.length > depth)
      throw new RangeError(
        inner
          ? `${inner.path} lies inside ${place}, which this write also sets: set one of them`
          : `${place} is named twice: name each place once`,
      )
    }
    if (Array.isArray(at)) {
      const copy: (Schema.Json | undefined)[] = [...at]
      const slots = groupBy(group, (e) => {
        const seg = e.parts[depth]
        const i = seg === "-" ? copy.length : entryOf(copy, seg)
        if (i < 0) {
          invalid(e.index, `${pointerOf([...path, seg])}: no entry has the id ${seg}; append with ${pointerOf(path)}/-`)
          return undefined
        }
        if (i > copy.length || (i === copy.length && e.parts.length > depth + 1)) {
          invalid(e.index, `${pointerOf([...path, seg])}: not an index of an array of ${copy.length}`)
          return undefined
        }
        if (i === copy.length) copy.push(e.to)
        return i
      })
      for (const [i, siblings] of slots) copy[i] = go(at[i], siblings, [...path, i])
      return copy.filter((v) => v !== undefined)
    }
    if (at !== undefined && !isObject(at)) {
      for (const e of group) invalid(e.index, `${pointerOf(path) || "/"}: holds no fields`)
      return at
    }
    const obj = new Map(Object.entries(at ?? {}))
    for (const [key, siblings] of groupBy(group, (e) => e.parts[depth])) {
      const inner = go(obj.get(key), siblings, [...path, key])
      if (inner === undefined) obj.delete(key)
      else obj.set(key, inner)
    }
    return Object.fromEntries(obj)
  }
  return edits.length ? go(value, edits, []) : value
}

/** One place a write changes: what was there and what is now (a side absent: nothing there). */
export const Change = Schema.Struct({
  path: Schema.String,
  before: Schema.optionalKey(Schema.Json),
  after: Schema.optionalKey(Schema.Json),
})
export type Change = typeof Change.Type

const same = (a: Schema.Json | undefined, b: Schema.Json | undefined) =>
  a === b || (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b))

/** What changed from `before` to `after`, leaf by leaf: fields by name, arrays by index (an append is its new
 *  indexes), anything else whole. A person reads a write off this, with nothing else fetched. */
export const diffValues = (
  before: Schema.Json | undefined,
  after: Schema.Json | undefined,
  at: (string | number)[] = [],
): Change[] => {
  if (same(before, after)) return []
  if (isObject(before) && isObject(after))
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((k) =>
      diffValues(before[k], after[k], [...at, k]),
    )
  if (Array.isArray(before) && Array.isArray(after))
    return Array.from({ length: Math.max(before.length, after.length) }, (_, i) =>
      diffValues(before[i], after[i], [...at, i]),
    ).flat()
  return [
    {
      path: pointerOf(at),
      ...(before !== undefined && { before }),
      ...(after !== undefined && { after }),
    },
  ]
}

/** A receipt as a client draws it, whole: the receipt, what it changed, and whether it can be undone now. */
export const ReceiptView = Schema.Struct({
  receipt: MutationReceipt,
  changes: Schema.Array(Change),
  standing: ReceiptStanding,
})
export type ReceiptView = typeof ReceiptView.Type
