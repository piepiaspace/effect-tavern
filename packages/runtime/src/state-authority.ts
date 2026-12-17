// Field ownership: `"x-authority": "logic"` marks mechanism data card.logic alone writes (its `act`, and the
// `normalize` it runs), the subtree under it included. Record, a player's edit and the world's `patch` read it and
// never write it: an act runs once and is never replayed, so what it owns has no other writer.
import type { Schema } from "effect"
import type { Card } from "./card.ts"
import type { Diagnostic, LintOptions } from "./lint.ts"
import { fieldLabel, StateError, type CompiledState, type ResolvedNode } from "./state.ts"
import { dottedPath, getAtPointer, schemaPathOf } from "./state-schema.ts"

const ownedFields = new WeakMap<CompiledState, readonly ResolvedNode[]>()
/** The fields card.logic alone writes (`"x-authority": "logic"`, on the field or a parent). */
const logicOwnedFields = (compiled: CompiledState): readonly ResolvedNode[] => {
  let hit = ownedFields.get(compiled)
  if (!hit) ownedFields.set(compiled, (hit = compiled.listFields().filter((f) => f.annotations.authority === "logic")))
  return hit
}

/** The logic-owned fields whose value differs between `before` and `after`: what a write by anyone but card.logic may
 *  not do. Record's draft, a player's edit and the world's `patch` are all read through this one check. */
const logicOwnedChanges = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): ResolvedNode[] =>
  logicOwnedFields(compiled).filter(
    (f) => JSON.stringify(getAtPointer(before, f.pointer)) !== JSON.stringify(getAtPointer(after, f.pointer)),
  )

/** Throws when `after` changes a field only card.logic writes. */
export const refuseLogicOwned = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): void => {
  const changed = logicOwnedChanges(compiled, before, after)
  if (changed.length)
    throw new StateError({
      message: `${changed.map(fieldLabel).join(", ")}: written by card.logic alone ("x-authority": "logic"); read it, never write it`,
      path: changed[0].pointer,
    })
}

/** Lint: a field only card.logic writes, on a card whose logic writes nothing, never moves. */
export const logicOwnedUnwritten = (card: Card, compiled: CompiledState, options: LintOptions): Diagnostic[] => {
  if (card.logic && options.logicWrites !== false) return []
  const owned = logicOwnedFields(compiled)
  return owned
    .filter((f) => !owned.some((o) => f.pointer.startsWith(o.pointer + "/")))
    .map((f) => ({
      rule: "logic-owned-unwritten",
      level: "warn" as const,
      path: schemaPathOf(f.pointer),
      message: `${dottedPath(f.pointer)} is written by card.logic alone ("x-authority": "logic"), and card.logic declares no act or normalize`,
      hint: "write it in card.logic.act, or drop the mark so record can write it",
    }))
}
