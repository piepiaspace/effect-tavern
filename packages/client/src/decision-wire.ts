import type { DecisionProbe, DecisionProvider, DecisionTarget } from "@effect-tavern/provider/src/decision.ts"
import type { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "./atom.ts"
import { decision } from "./library.ts"
import { req } from "./route.ts"
import { serialWrites } from "./asset-writes.ts"

const decisionWrites = serialWrites()

export const fetchDecision = async (signal?: AbortSignal): Promise<void> => {
  const value = await req("GET /decision", { signal })
  if (!signal?.aborted) registry.set(decision, value)
}

export const putDecisionProvider = (entry: DecisionProvider): Promise<void> =>
  decisionWrites.run("decision", async () => {
    const { id, ...payload } = entry
    registry.set(decision, await req("PUT /decision/providers/:id", { params: { id }, payload }))
  })

export const patchDecisionProvider = (id: ProviderId, fn: (p: DecisionProvider) => DecisionProvider): Promise<void> =>
  decisionWrites.run("decision", async () => {
    const cur = registry.get(decision).providers.find((p) => p.id === id)
    if (!cur) return
    const { id: _, ...payload } = fn(cur)
    registry.set(decision, await req("PUT /decision/providers/:id", { params: { id }, payload }))
  })

export const deleteDecisionProvider = (id: ProviderId): Promise<void> =>
  decisionWrites.run("decision", async () => {
    registry.set(decision, await req("DELETE /decision/providers/:id", { params: { id } }))
  })

export const setDecisionActive = (target: DecisionTarget | null): Promise<void> =>
  decisionWrites.run("decision", async () => {
    registry.set(decision, await req("PUT /decision/active", { payload: target }))
  })

/** Once every decision write asked for so far has landed or failed. */
export const decisionSaved = decisionWrites.settle

export const testDecisionModel = (id: ProviderId, model: ModelId): Promise<DecisionProbe> =>
  req("POST /decision/providers/:id/test", { params: { id }, payload: { model } })
