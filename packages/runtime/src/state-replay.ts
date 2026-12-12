import type { JsonPatch, Schema } from "effect"
import { applyPatch } from "./state.ts"

/** A stored patch replayed over its parent's state as it is now. A correction on an ancestor (setField) is never
 *  refused for its descendants, so an op may meet a path that is gone: a `replace` whose key is gone adds it, an op
 *  whose parent is gone is dropped, and the rest of the patch still lands. */
export const replayPatch = (base: Schema.Json, patch: readonly JsonPatch.JsonPatchOperation[]): Schema.Json => {
  if (!patch.length) return base
  try {
    return applyPatch(base, patch)
  } catch {
    let cur = base
    for (const op of patch) {
      try {
        cur = applyPatch(cur, [op])
      } catch {
        if (op.op !== "replace") continue
        try {
          cur = applyPatch(cur, [{ ...op, op: "add" }])
        } catch {
          // the op's parent is gone: nothing of it stands
        }
      }
    }
    return cur
  }
}
