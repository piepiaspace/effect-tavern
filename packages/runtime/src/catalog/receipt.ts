// The write side's pure parts (M3), shaped now so its writes land without a second mechanism: a write op declares
// `mutatesAsset` (the guard asks or allows by scope), names its receipt (`CatalogOp.receipt`, which the audit and the
// conversation's tool call keep), and refuses any write that would carry or clobber credential material. A receipt holds
// the whole value before and after as content addresses in the blob store; undoing it is allowed only while the target
// still hashes to what the write left, so a later hand edit is never overwritten. Browser-safe.
import { Effect, Schema } from "effect"
import { CapabilityError, capabilityOf, type OpPath } from "../capabilities/env.ts"
import { ObjectId } from "../ids.ts"
import { canonicalJson, hashUtf8 } from "../storage.ts"
import { credentialOverlap } from "./untrusted.ts"

/** What a write may target. `routing` and `provider` hold credential references: their writes pass the credential guard. */
export const ReceiptTarget = Schema.Literals(["routing", "provider", "hat", "card", "pack", "persona"])
export type ReceiptTarget = typeof ReceiptTarget.Type

export const MutationReceipt = Schema.Struct({
  id: Schema.String,
  /** The operation that wrote it. */
  op: Schema.String,
  /** The model's one-line reason, shown as it is on the confirmation and on the undo. */
  summary: Schema.String,
  targetKind: ReceiptTarget,
  targetId: Schema.String,
  /** The target's whole value before and after, by `snapshotHash` (both kept in the blob store). */
  beforeHash: ObjectId,
  afterHash: ObjectId,
  createdAt: Schema.Int,
  undoneAt: Schema.optionalKey(Schema.Int),
})
export type MutationReceipt = typeof MutationReceipt.Type

/** A target's value as a receipt addresses it: its canonical JSON's hash, so key order never reads as a change. */
export const snapshotHash = (value: Schema.Json): ObjectId => hashUtf8(canonicalJson(value))

/** Whether a receipt can be undone now: `undoable` while the target still hashes to what the write left, `conflict`
 *  once something else changed it, `undone` when it already was. */
export const undoStanding = (receipt: MutationReceipt, current: Schema.Json): "undoable" | "conflict" | "undone" =>
  receipt.undoneAt !== undefined ? "undone" : snapshotHash(current) === receipt.afterHash ? "undoable" : "conflict"

/** Refuse a write whose new value, or the value it replaces at the same target, holds credential material
 *  (untrusted.ts `credentialOverlap`): a key is never written by a model, never snapshotted into a receipt, and never
 *  replaced by its own mask on an undo. */
export const assertNoCredentialOverlap = (
  op: OpPath,
  write: Schema.Json,
  before: Schema.Json | undefined,
): Effect.Effect<void, CapabilityError> => {
  const overlap = credentialOverlap(write, before)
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
