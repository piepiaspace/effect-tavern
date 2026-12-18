// Field ownership: `"x-authority": "logic"` marks mechanism data card.logic alone writes (its `act`, and the
// `normalize` it runs), the subtree under it included. Record, a player's edit and the world's `patch` read it and
// never write it: an act runs once and is never replayed, so what it owns has no other writer. Who writes is apart
// from who sees: `"x-hidden"` only keeps a field from the player and the narrator, and record writes a hidden field
// as any other unless it carries this mark too.
import type { JsonPatch, Schema } from "effect"
import type { Card } from "./card.ts"
import type { Diagnostic, LintOptions } from "./lint.ts"
import { fieldLabel, StateError, type CompiledState, type ResolvedNode } from "./state.ts"
import { dottedPath, getAtPointer, pointerToTokens, schemaPathOf, tokensToPointer } from "./state-schema.ts"

interface Ownership {
  /** The marked fields, outermost: an object marked whole stands for every field under it. */
  readonly owned: readonly ResolvedNode[]
  /** The fields under no mark. */
  readonly free: readonly ResolvedNode[]
}
const ownerships = new WeakMap<CompiledState, Ownership>()
const ownershipOf = (compiled: CompiledState): Ownership => {
  const hit = ownerships.get(compiled)
  if (hit) return hit
  const owned = new Map<string, ResolvedNode>()
  const free: ResolvedNode[] = []
  for (const f of compiled.listFields()) {
    const tokens = pointerToTokens(f.pointer)
    let mark: ResolvedNode | undefined
    for (let i = 1; i <= tokens.length && !mark; i++) {
      const node = compiled.resolvePointer(tokensToPointer(tokens.slice(0, i)))
      if (node?.annotations.authority === "logic") mark = node
    }
    if (mark) owned.set(mark.pointer, mark)
    else free.push(f)
  }
  const made = { owned: [...owned.values()], free }
  ownerships.set(compiled, made)
  return made
}

const changedAt = (fields: readonly ResolvedNode[], before: Schema.Json, after: Schema.Json) =>
  fields.filter(
    (f) => JSON.stringify(getAtPointer(before, f.pointer)) !== JSON.stringify(getAtPointer(after, f.pointer)),
  )

/** Throws when `after` changes a field only card.logic writes: record's draft is read through this check. */
export const refuseLogicOwned = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): void => {
  const changed = changedAt(ownershipOf(compiled).owned, before, after)
  if (changed.length)
    throw new StateError({
      message: `${changed.map(fieldLabel).join(", ")}: written by card.logic alone ("x-authority": "logic"); read it, never write it`,
      path: changed[0].pointer,
    })
}

/** Throws when a patch writes a field only card.logic writes: an op at it or under it, or at any path above it (a parent
 *  replaced or removed writes it too, and would again over whatever state the patch is later folded on). A player's
 *  edit and the world's `patch` are read through this one check; record's draft, a whole state, through
 *  `refuseLogicOwned`. */
export const refuseLogicOwnedOps = (compiled: CompiledState, ops: readonly JsonPatch.JsonPatchOperation[]): void => {
  const { owned } = ownershipOf(compiled)
  if (!owned.length) return
  for (const { path } of ops) {
    const hit = owned.find(
      (f) => path === f.pointer || path.startsWith(f.pointer + "/") || f.pointer.startsWith(path + "/"),
    )
    if (hit)
      throw new StateError({
        message: `${fieldLabel(hit)}: written by card.logic alone ("x-authority": "logic"); ${path === hit.pointer ? "" : `${path || "/"} holds it, so `}read it, never write it`,
        path: hit.pointer,
      })
  }
}

/** The fields under no mark that card.logic changed between `before` and `after`: a mechanism's data that record and
 *  the player may still write. Deliberate when both are meant to; a card scenario names them (support/scenario.ts). */
export const unmarkedLogicWrites = (compiled: CompiledState, before: Schema.Json, after: Schema.Json): string[] =>
  changedAt(ownershipOf(compiled).free, before, after).map((f) => dottedPath(f.pointer))

/** Lint: a field only card.logic writes, on a card whose logic writes nothing, never moves. */
export const logicOwnedUnwritten = (card: Card, compiled: CompiledState, options: LintOptions): Diagnostic[] => {
  if (card.logic && options.logicWrites !== false) return []
  return ownershipOf(compiled).owned.map((f) => ({
    rule: "logic-owned-unwritten",
    level: "warn" as const,
    path: schemaPathOf(f.pointer),
    message: `${dottedPath(f.pointer)} is written by card.logic alone ("x-authority": "logic"), and card.logic declares no act or normalize`,
    hint: "write it in card.logic.act, or drop the mark so record can write it",
  }))
}
