// A routed pair against the providers as they stand: what it names, and why it names nothing usable.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"

/** A pair's provider and model, while both exist. */
export const pairedModel = (providers: readonly Provider[], pair: Pair | undefined) => {
  const p = providers.find((x) => x.id === pair?.provider)
  const m = p?.models.find((x) => x.id === pair?.model)
  return p && m && { p, m }
}

/** Why a routed pair is not on offer: its provider or model gone, or its provider off; nothing when it is live. The
 *  name is the provider's, or its id once it is gone. */
export const stalePair = (
  providers: readonly Provider[],
  pair: Pair | undefined,
): { reason: "removed" | "disabled"; name: string; model: string } | undefined => {
  if (!pair) return undefined
  const p = providers.find((x) => x.id === pair.provider)
  const gone = !p || !p.models.some((m) => m.id === pair.model)
  if (!gone && p.enabled) return undefined
  return { reason: gone ? "removed" : "disabled", name: p?.name ?? pair.provider, model: pair.model }
}
