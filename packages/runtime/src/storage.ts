// Content addresses and checkpoint wire contracts shared across hosts.
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { Schema } from "effect"

import { ObjectId } from "./ids.ts"
export { ObjectId } from "./ids.ts"

export { canonicalJson } from "./canonical-json.ts"

export const hashBytes = (bytes: Uint8Array): ObjectId => ObjectId.make(bytesToHex(sha256(bytes)))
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
