// Content addresses and checkpoint wire contracts shared across hosts.
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { Schema } from "effect"

import { ObjectId } from "./ids.ts"
export { ObjectId } from "./ids.ts"

import { normalizeDelta } from "./agents/delta.ts"
import { canonicalJson } from "./canonical-json.ts"
import { normalizeHatDelivery } from "./hat-delivery.ts"
import type { Hat } from "./fragment.ts"
export { canonicalJson }
// The browser needs only the hex string. Host boundaries brand the digest with ObjectId.
const digest = (bytes: Uint8Array) => bytesToHex(sha256(bytes))
/** An asset's one revision, on every surface: the hash of its canonical JSON, normalized by `normalizedAsset`. */
export const revisionHash = (value: unknown) => digest(utf8ToBytes(canonicalJson(value)))
/** The one shape an asset is hashed, compared and merged in: switches explicit, nothing of the install's own (a
 *  credential, the default mark). */
export function normalizedAsset(kind: CheckpointKind | "provider" | "agent", value: unknown): Schema.Json {
  const asset = { ...(value as Record<string, unknown>) }
  if (kind === "hat") return normalizeHatDelivery(asset as unknown as Hat)
  if (kind === "agent") return normalizeDelta(asset)
  if (kind === "provider") for (const key of ["endpoints", "secret", "headers", "proxy"]) delete asset[key]
  if (kind === "persona" || kind === "pack") delete asset.default
  if (kind === "card" || kind === "pack")
    for (const key of kind === "card"
      ? ["lore", "fiction", "lexicon", "theaters"]
      : ["entries", "lexicon", "theaters"]) {
      const items = asset[key],
        flag = key === "theaters" ? "on" : "enabled"
      if (Array.isArray(items))
        asset[key] = items.map((item) => (item && typeof item === "object" ? { [flag]: true, ...item } : item))
    }
  return asset as Schema.Json
}

export const hashBytes = (bytes: Uint8Array): ObjectId => ObjectId.make(digest(bytes))
export const wellFormedText = (s: string) => !/\p{Surrogate}/u.test(s)
export function hashUtf8(s: string): ObjectId {
  if (!wellFormedText(s)) throw new TypeError("Unpaired surrogate in UTF-8 text")
  return hashBytes(utf8ToBytes(s))
}

export const CheckpointKind = Schema.Literals(["hat", "pack", "card", "persona"])
export type CheckpointKind = typeof CheckpointKind.Type

export const CheckpointStanding = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("clean"),
    hash: ObjectId,
    updatedAt: Schema.NullOr(Schema.Int),
  }),
  Schema.Struct({
    status: Schema.Literal("drifted"),
    workingHash: ObjectId,
    anchorHash: ObjectId,
    updatedAt: Schema.NullOr(Schema.Int),
  }),
])
export type CheckpointStanding = typeof CheckpointStanding.Type

export const deriveStanding = (
  workingHash: ObjectId,
  anchor: { hash: ObjectId; updatedAt: number | null },
): CheckpointStanding =>
  workingHash === anchor.hash
    ? { status: "clean", hash: anchor.hash, updatedAt: anchor.updatedAt }
    : { status: "drifted", workingHash, anchorHash: anchor.hash, updatedAt: anchor.updatedAt }

export const CheckpointMutation = Schema.Struct({
  action: Schema.Literals(["pin", "revert"]),
  expectedWorkingHash: ObjectId,
  expectedAnchorHash: ObjectId,
  rev: Schema.optionalKey(Schema.String),
})
export type CheckpointMutation = typeof CheckpointMutation.Type

export const CheckpointConflict = Schema.Struct({
  reason: Schema.Literal("hat-name-taken"),
  name: Schema.String,
  takenByHatId: Schema.String,
})
export type CheckpointConflict = typeof CheckpointConflict.Type

export interface NamedAnchor {
  readonly id: string
  readonly name: string
  readonly hash: ObjectId
  readonly createdAt: number
  readonly originEdited: boolean
}
