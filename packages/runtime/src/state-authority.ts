// Field ownership: `"x-authority": "logic"` marks mechanism data card.logic alone writes (its `act`, and the
// `normalize` it runs), the subtree under it included. Record, a player's edit and the world's `patch` read it and
// never write it: an act runs once and is never replayed, so what it owns has no other writer. Who writes is apart
// from who sees: `"x-hidden"` only keeps a field from the player and the narrator, and record writes a hidden field
// as any other unless it carries this mark too.
//
// Authority is a check over values, not over ops: after a write by anyone but card.logic, every place card.logic owns
// holds what it held before, wherever the mark sits (a nullable object, a union's branch, an array's items, a
// dictionary's open keys; state-walk.ts). A place that held nothing before holds nothing after: a writer that brings a
// parent into being (`boss` from null to an object) leaves its owned fields out, and card.logic's `normalize` gives
// them their first value. A write that rewrites an ancestor whole and keeps every owned value as it was stands; one
// that changes, removes or brings in an owned value is refused, record's draft (Code Mode's whole state included) and a
// player's edit alike, through `refuseLogicWrites`.
import { JsonPatch, type Schema } from "effect"
import type { Card } from "./card.ts"
import { canonicalJson } from "./canonical-json.ts"
import type { Diagnostic, LintOptions } from "./lint.ts"
import { logicMarks } from "./partial-json-schema.ts"
import { fieldLabel, StateError, type CompiledState } from "./state.ts"
import { dottedPath, getAtPointer, hasAtPointer } from "./state-schema.ts"
import { markedIn, omitAt } from "./state-walk.ts"

const owned = (a: { readonly authority?: "logic" }) => a.authority === "logic"
const held = (doc: Schema.Json, pointer: string) =>
  hasAtPointer(doc, pointer) ? canonicalJson(getAtPointer(doc, pointer)) : undefined

/** Throws when `after`, written by anyone but card.logic over `before`, changes what a place card.logic owns holds
 *  (in either state): record's draft before its `normalize`, a player's edit applied. */
export const refuseLogicWrites = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): void => {
  const places = new Set([
    ...markedIn(compiled.representation, before, owned),
    ...markedIn(compiled.representation, after, owned),
  ])
  const changed = [...places].filter((p) => held(before, p) !== held(after, p))
  if (!changed.length) return
  const label = (p: string) =>
    fieldLabel({
      pointer: p,
      annotations: compiled.resolvePointer(p, hasAtPointer(after, p) ? after : before)?.annotations ?? {},
    })
  throw new StateError({
    message: `${changed.map(label).join(", ")}: written by card.logic alone ("x-authority": "logic"); read it, never write it`,
    path: changed[0],
  })
}

/** A player's edit or the world's `patch`, checked by what it leaves: `refuseLogicWrites` over the state it lands on.
 *  Returns what to keep of it: the change it makes, so no op of it stands at a place it left as it was and lands again
 *  over whatever its node later folds on. */
export const authoredPatch = (
  compiled: CompiledState,
  before: Schema.Json,
  after: Schema.Json,
): JsonPatch.JsonPatch => {
  refuseLogicWrites(compiled, before, after)
  return JsonPatch.get(before, after)
}

/** What card.logic changed between `before` and `after` outside every place it owns: a mechanism's data that record and
 *  the player may still write. Deliberate when both are meant to; a card scenario names them (support/scenario.ts). */
export const unmarkedLogicWrites = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): string[] => {
  const free = (s: Schema.Json) => (omitAt(s, markedIn(compiled.representation, s, owned)) ?? null) as Schema.Json
  return [...new Set(JsonPatch.get(free(before), free(after)).map((op) => dottedPath(op.path)))]
}

/** Lint: a field only card.logic writes, on a card whose logic writes nothing, never moves. */
export const logicOwnedUnwritten = (card: Card, compiled: CompiledState, options: LintOptions): Diagnostic[] => {
  if (card.logic && options.logicWrites !== false) return []
  return logicMarks(compiled.spec.schema).map((m) => ({
    rule: "logic-owned-unwritten",
    level: "warn" as const,
    path: `state.schema${m.at}`,
    message: `${m.name || "the state"} is written by card.logic alone ("x-authority": "logic"), and card.logic declares no act or normalize`,
    hint: "write it in card.logic.act, or drop the mark so record can write it",
  }))
}
