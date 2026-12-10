// The card's state schema compiled once per spec: the fields a client draws (record.ts, manifest.ts) and the scope a
// condition reads (media.ts). A card view read again carries the same spec object as long as the card is unchanged, so
// the cache is keyed by it.
import { compileState, fieldMeta, type CompiledState, type StateSpec } from "@effect-tavern/runtime/src/state.ts"
import type { State } from "@effect-tavern/runtime/src/cond.ts"

const cache = new WeakMap<StateSpec, CompiledState>()
let empty: CompiledState | undefined

export const compiledOf = (spec: StateSpec | undefined): CompiledState => {
  if (!spec) return (empty ??= compileState())
  let hit = cache.get(spec)
  if (!hit) cache.set(spec, (hit = compileState(spec)))
  return hit
}

/** What a condition reads at a state (runtime cond.ts): the state, its derived values and every field's band. */
export const condScope = (
  compiled: CompiledState,
  state: unknown,
  derived: Readonly<Record<string, unknown>> = {},
): State => ({ state, derived, meta: fieldMeta(compiled, state) })
