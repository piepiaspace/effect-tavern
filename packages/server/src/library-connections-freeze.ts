// Freeze provider, secret, proxy, hat, decision, budget, and execution state once at Run entry.
import {
  bind,
  capabilities,
  connection,
  ConnectionError,
  modelError,
  NoModel,
  type BoundDecision,
  type CompileOptions,
  type DecisionConfig,
  type Fetch,
  type Model,
  type ModelEntry,
  type Provider,
  type Secret,
} from "@effect-tavern/provider"
import { resolveWork } from "@effect-tavern/runtime/src/agents/index.ts"
import type { WindowBudget } from "@effect-tavern/runtime/src/budget.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { storyExecution } from "@effect-tavern/runtime/src/pipeline/plans.ts"
import type { Pair, Phase } from "@effect-tavern/runtime/src/session.ts"
import { roleForWork, type ResolvedAgents } from "@effect-tavern/runtime/src/story-agents.ts"
import { Effect } from "effect"
import type { ModelId } from "@effect-tavern/runtime/src/ids.ts"
import { decisionConnection } from "./connections.ts"
import { envPhase } from "./library-agents.ts"
import type { EnvModel } from "./library-connections.ts"
import { outbound } from "./proxy-host.ts"

export const freezeConnections = ({
  providers,
  secrets,
  vaultSecrets,
  proxy,
  decisionConfig,
  budget,
  hatOf,
  frozenAgents,
  pinned,
  sandbox,
  env,
  upstream,
  modelEntry,
  workAtFor,
}: {
  providers: readonly Provider[]
  secrets: readonly Secret[]
  vaultSecrets: readonly string[]
  proxy: string | false | undefined
  decisionConfig: DecisionConfig | undefined
  budget: WindowBudget
  hatOf: (id: string) => Hat | undefined
  frozenAgents: ResolvedAgents
  pinned: boolean
  sandbox: boolean
  env: EnvModel | undefined
  upstream?: string
  modelEntry: (p: Provider, model: ModelId) => ModelEntry
  workAtFor: (target: ResolvedAgents, phase: Phase, task?: string) => { role: ResolvedAgents[string]; work: string }
}) => {
  const frozenProviders = new Map(providers.map((p) => [p.id, p] as const))
  const frozenSecrets = new Map(secrets.map((s) => [s.id, s] as const))
  const frozenHats = new Map<string, Hat>()
  for (const role of Object.values(frozenAgents)) {
    for (const w of Object.values(role.delta.works ?? {})) {
      if (w.hat && !frozenHats.has(w.hat)) {
        const h = hatOf(w.hat)
        if (h) frozenHats.set(w.hat, h)
      }
    }
  }
  const frozenRouteInfo = new Map(
    [...frozenProviders.values()].map((p) => {
      const models = new Map<string, { readonly tools: boolean }>()
      for (const m of p.models)
        if (!models.has(m.id))
          models.set(m.id, capabilities({ format: m.format ?? p.defaultFormat, capabilities: m.capabilities }))
      return [p.id, models] as const
    }),
  )
  const frozenRoute = (agentId: string, work: string): { readonly tools: boolean } | undefined => {
    const role = Object.hasOwn(frozenAgents, agentId) ? frozenAgents[agentId] : undefined
    if (!role) return undefined
    const pair = pinned ? undefined : resolveWork(role, work).settings.model
    if (pair) return frozenRouteInfo.get(pair.provider)?.get(pair.model) ?? { tools: true }
    return env && { tools: env(envPhase(work)).tools !== false }
  }
  const frozenExecution = storyExecution({
    sandbox,
    agents: frozenAgents,
    tools: (work) => frozenRoute(roleForWork(work, frozenAgents).definition.id, work)?.tools ?? true,
  })
  const frozenNetwork =
    (c: { proxy?: string | false }): Fetch =>
    (input, init) =>
      outbound(input, init, c.proxy ?? proxy)
  const frozenResolve = (pair: Pair, onExchange?: CompileOptions["onExchange"]): Model => {
    const p = frozenProviders.get(pair.provider)
    if (!p) throw new ConnectionError({ code: "provider-missing", message: `no provider ${pair.provider}` })
    const m = modelEntry(p, pair.model)
    const c = connection(p, m, p.secret === undefined ? undefined : frozenSecrets.get(p.secret))
    const bound = bind(c, {
      onExchange,
      fetch: frozenNetwork(c),
      secrets: () => vaultSecrets,
      ...(upstream !== undefined && { session: upstream }),
    })
    return { ...bound, provider: pair.provider }
  }
  const frozenModel = (phase: Phase, onExchange?: CompileOptions["onExchange"], task?: string): Model => {
    const { role, work } = workAtFor(frozenAgents, phase, task)
    const { agent, settings } = resolveWork(role, work)
    const pair = pinned ? undefined : settings.model
    if (pair) return frozenResolve(pair, onExchange)
    if (!env) throw new NoModel({ agent, work })
    return env(envPhase(work), onExchange)
  }
  const frozenDecision = (onExchange?: CompileOptions["onExchange"]): BoundDecision | undefined => {
    const c = decisionConfig
    if (!c?.enabled) return undefined
    return {
      modelId: c.model.trim(),
      connection: JSON.stringify([c.driver, c.url, c.secret]),
      decide: (state, questions, options) =>
        Effect.suspend(() => {
          try {
            return decisionConnection(c, c.secret === undefined ? undefined : frozenSecrets.get(c.secret), {
              fetch: frozenNetwork(c),
              secrets: () => vaultSecrets,
              onExchange,
              ...(upstream !== undefined && { session: upstream }),
            }).model.decide(state, questions, options)
          } catch (cause) {
            if (!(cause instanceof ConnectionError)) throw cause
            return Effect.fail(modelError(cause))
          }
        }),
    }
  }
  return {
    agents: frozenAgents,
    model: frozenModel,
    route: frozenRoute,
    hat: (id: string) => frozenHats.get(id),
    decision: frozenDecision,
    budget,
    execution: frozenExecution,
  }
}
