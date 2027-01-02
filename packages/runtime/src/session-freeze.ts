// Single-Run configuration freeze (DP₁): every stage inside one Run observes the same coherent snapshot.
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { BoundDecision } from "@effect-tavern/provider/src/decide.ts"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import type { PreparedCard } from "./assembly.ts"
import type { WindowBudget } from "./budget.ts"
import type { Hat } from "./fragment.ts"
import type { Rows } from "./layer.ts"
import type { ModelServices } from "./pipeline/calls.ts"
import type { StageExecution } from "./plan.ts"
import { sameValue } from "./same.ts"
import type { Phase } from "./session.ts"
import type { ResolvedAgents } from "./story-agents.ts"

/** Coherent configuration frozen once at Run entry: all stages within a Run observe this exact snapshot. */
export interface RunSnapshot {
  readonly prepared: PreparedCard
  readonly rows: Rows
  readonly agents: ResolvedAgents
  readonly model: (phase: Phase, onExchange?: OnExchange, task?: string, agent?: string) => Model
  readonly route?: ModelServices["route"]
  readonly hat?: (id: string) => Hat | undefined
  readonly decision?: (onExchange?: OnExchange) => BoundDecision | undefined
  readonly budget: WindowBudget
  readonly execution?: StageExecution
}

export const sameRows = (a: Rows, b: Rows): boolean =>
  sameValue(a.pack, b.pack) &&
  sameValue(a.personaChoice, b.personaChoice) &&
  sameValue(a.persona, b.persona) &&
  sameValue(a.names, b.names) &&
  sameValue(a.palette, b.palette) &&
  sameValue(a.products, b.products) &&
  a.persistedProducts === b.persistedProducts

/** Whether a fixed card's theater `on` flags match an earlier snapshot (detects in-place toggles). */
export const sameFlags = (
  a: readonly (boolean | undefined)[] | undefined,
  b: readonly { readonly on?: boolean }[] | undefined,
): boolean => {
  if (!a) return !b
  if (!b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i].on) return false
  return true
}

/** Default in-process freeze for sessions without a host-supplied `freezeRun` hook. */
export const defaultFreezeRun = (deps: {
  readonly prepared: PreparedCard
  readonly rows: Rows
  readonly agents: ResolvedAgents
  readonly model: RunSnapshot["model"]
  readonly route?: ModelServices["route"]
  readonly hat?: (id: string) => Hat | undefined
  readonly decision?: RunSnapshot["decision"]
  readonly budget: WindowBudget
  readonly execution?: StageExecution
}): RunSnapshot => {
  const frozenHats = new Map<string, Hat>()
  if (deps.hat) {
    for (const role of Object.values(deps.agents)) {
      for (const w of Object.values(role.delta.works ?? {})) {
        if (w.hat && !frozenHats.has(w.hat)) {
          const h = deps.hat(w.hat)
          if (h) frozenHats.set(w.hat, h)
        }
      }
    }
  }
  return {
    prepared: deps.prepared,
    rows: deps.rows,
    agents: deps.agents,
    model: deps.model,
    route: deps.route,
    hat: deps.hat ? (id) => frozenHats.get(id) : undefined,
    decision: deps.decision,
    budget: deps.budget,
    ...(deps.execution && { execution: deps.execution }),
  }
}
