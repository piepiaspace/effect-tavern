// A role's work names its model here and nothing else: its effort and Hat go on where it is opened (story-agents.ts
// `roleInvocation`). The host binds a connection only when the work runs.
import { resolveWork, type ResolvedAgent, type ResolvedWork } from "@effect-tavern/runtime/src/agents/index.ts"
import type { WindowBudget } from "@effect-tavern/runtime/src/budget.ts"
import type { StoryNarratorChoice } from "@effect-tavern/runtime/src/layer.ts"
import { storyExecution } from "@effect-tavern/runtime/src/pipeline/plans.ts"
import { roleForWork, withStoryNarrator, type ResolvedAgents } from "@effect-tavern/runtime/src/story-agents.ts"
import { agentLibrary, envPhase } from "./library-agents.ts"
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import {
  bind,
  capabilities,
  connection,
  ConnectionError,
  decisionConnectionOf,
  headerSecrets,
  modelError,
  secretType,
  secretView,
  type BoundDecision,
  type Capabilities,
  type CompileOptions,
  type DecisionConnection,
  type DecisionProvider,
  type DecisionSettings,
  type DecisionTarget,
  type Model,
  type Provider,
  type Secret,
} from "@effect-tavern/provider"
/** No pair for the work and no model handed in. Its `code` rides the stream's `error` event (serve.ts), so the client
 *  offers its way into Settings → Agent without reading the message; a pair with no connection (providers.ts
 *  `ConnectionError`) rides it the same way, into Settings → 服务商, and every other failure by its fault code. */
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import type { RouteModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { Hat, hatToolProblem, normalizeHatDelivery } from "@effect-tavern/runtime/src/fragment.ts"
import { HatId, ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { RouteFacts } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import type { Pair, Phase } from "@effect-tavern/runtime/src/session.ts"
import { Effect, Schema } from "effect"
import { decodeStoredHat } from "./checkpoint.ts"
import { decisionConnection, modelEntry } from "./connections.ts"
import type { Data } from "./data.ts"
import { InvalidRequest } from "./errors.ts"
import { connectionProbes } from "./library-probes.ts"
import { outbound } from "./proxy-host.ts"
import { readInput } from "./request-input.ts"

export const decodeHat = Schema.decodeUnknownSync(Hat)
/** A model handed in whole, for a work that names none: MODEL=fake's (dev.ts), a test's own. */
export type EnvModel = (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model

export const connections = ({
  data,
  env,
  pinned,
  sandbox,
}: {
  data: Data
  env: EnvModel | undefined
  pinned: boolean
  sandbox: boolean
}) => {
  interface ConfigSnapshot {
    readonly version: number
    providers?: ReadonlyMap<string, Provider>
    secrets?: ReadonlyMap<string, Secret>
    vaultSecrets?: readonly string[]
    proxy?: string | false | undefined
    proxyLoaded?: boolean
    hats?: ReadonlyMap<string, Hat>
    decisionProviders?: ReadonlyMap<string, DecisionProvider>
    decisionActive?: DecisionTarget | null
    decisionActiveLoaded?: boolean
    routes?: ReadonlyMap<string, ReadonlyMap<string, Capabilities>>
    baseAgents?: ResolvedAgents
    budget?: WindowBudget
  }
  let snapshotCache: ConfigSnapshot | undefined
  const currentSnapshot = (): ConfigSnapshot => {
    const version = data.configVersion()
    if (!snapshotCache || snapshotCache.version !== version) snapshotCache = { version }
    return snapshotCache
  }
  const providersOf = (s: ConfigSnapshot) => (s.providers ??= new Map(data.providers.list().map((p) => [p.id, p])))
  const secretsOf = (s: ConfigSnapshot) => (s.secrets ??= new Map(data.secrets.list().map((x) => [x.id, x])))
  const proxyOf = (s: ConfigSnapshot) =>
    s.proxyLoaded ? s.proxy : ((s.proxyLoaded = true), (s.proxy = data.network.read() ?? undefined))
  const decisionProvidersOf = (s: ConfigSnapshot) =>
    (s.decisionProviders ??= new Map(data.decision.providers.list().map((p) => [p.id, p])))
  const decisionActiveOf = (s: ConfigSnapshot) =>
    s.decisionActiveLoaded
      ? (s.decisionActive ?? null)
      : ((s.decisionActiveLoaded = true), (s.decisionActive = data.decision.active.read()))
  const vaultSecretsOf = (s: ConfigSnapshot): readonly string[] =>
    (s.vaultSecrets ??= [
      ...[...secretsOf(s).values()].map((x) => x.value),
      ...[...providersOf(s).values()].flatMap((p) => headerSecrets(p.headers)),
      ...[...decisionProvidersOf(s).values()].flatMap((p) => headerSecrets(p.headers)),
    ])
  const hatsOf = (s: ConfigSnapshot) =>
    (s.hats ??= new Map(data.hats.list().map((h) => [h.id, normalizeHatDelivery(h)])))
  const routesOf = (s: ConfigSnapshot) =>
    (s.routes ??= new Map(
      [...providersOf(s).values()].map((p) => {
        const models = new Map<string, Capabilities>()
        for (const m of p.models)
          if (!models.has(m.id))
            models.set(m.id, capabilities({ format: m.format ?? p.defaultFormat, capabilities: m.capabilities }))
        return [p.id, models] as const
      }),
    ))
  const hatIn = (s: ConfigSnapshot, id: string) => hatsOf(s).get(id)
  const hat = (id: string) => hatIn(currentSnapshot(), id)
  const roles = agentLibrary({ data, sandbox, env, pinned, hatOf: hat })
  const { agents, workAt, workAtFor } = roles
  const baseAgentsOf = (s: ConfigSnapshot) => (s.baseAgents ??= agents())
  const budgetOf = (s: ConfigSnapshot) => (s.budget ??= roles.budget())
  const captureSnapshot = (): ConfigSnapshot => {
    const s = currentSnapshot()
    providersOf(s)
    secretsOf(s)
    proxyOf(s)
    decisionProvidersOf(s)
    decisionActiveOf(s)
    vaultSecretsOf(s)
    hatsOf(s)
    routesOf(s)
    baseAgentsOf(s)
    budgetOf(s)
    return s
  }
  const agentsFor = (narrator?: StoryNarratorChoice) => withStoryNarrator(agents(), narrator)

  /** The fetch a connection goes out through: its own proxy, else the install's (proxy-host.ts). */
  const networkIn =
    (s: ConfigSnapshot, c: { proxy?: string | false }): Fetch =>
    (input, init) =>
      outbound(input, init, c.proxy ?? proxyOf(s))
  const network = (c: { proxy?: string | false }): Fetch => networkIn(currentSnapshot(), c)
  const providerIn = (s: ConfigSnapshot, id: string): Provider => {
    const p = providersOf(s).get(id)
    if (!p) throw new ConnectionError({ code: "provider-missing", message: `no provider ${id}` })
    return p
  }
  const providerOf = (id: string): Provider => providerIn(currentSnapshot(), id)
  const secretIn = (s: ConfigSnapshot, id?: SecretId) => (id === undefined ? undefined : secretsOf(s).get(id))
  const secretOf = (id?: SecretId) => secretIn(currentSnapshot(), id)
  const decisionProviderOf = (id: string): DecisionProvider | undefined =>
    decisionProvidersOf(currentSnapshot()).get(id)
  const decisionSettings = (): DecisionSettings => {
    const s = currentSnapshot()
    return { providers: [...decisionProvidersOf(s).values()], active: decisionActiveOf(s) }
  }
  const vaultSecrets = (): readonly string[] => vaultSecretsOf(currentSnapshot())
  const routedEntryIn = (s: ConfigSnapshot, pair: Pair) => {
    const p = providerIn(s, pair.provider)
    return { p, m: modelEntry(p, pair.model) }
  }
  const routedEntry = (pair: Pair) => routedEntryIn(currentSnapshot(), pair)
  /** What a routed entry can do, by its settings alone: a connection that would refuse a send still says it. */
  const capabilitiesOf = ({ p, m }: ReturnType<typeof routedEntry>) =>
    capabilities({ format: m.format ?? p.defaultFormat, capabilities: m.capabilities })
  const connectDecisionIn = (s: ConfigSnapshot, config: DecisionConnection, options?: CompileOptions) =>
    decisionConnection(config, secretIn(s, config.secret), {
      fetch: networkIn(s, config),
      secrets: () => vaultSecretsOf(s),
      ...options,
    })
  const connectDecision = (config: DecisionConnection, options?: CompileOptions) =>
    connectDecisionIn(currentSnapshot(), config, options)
  const resolveIn = (
    s: ConfigSnapshot,
    pair: Pair,
    onExchange?: CompileOptions["onExchange"],
    session?: string,
  ): Model => {
    const { p, m } = routedEntryIn(s, pair)
    const conn = connection(p, m, secretIn(s, p.secret))
    const bound = bind(conn, {
      onExchange,
      fetch: networkIn(s, conn),
      secrets: () => vaultSecretsOf(s),
      ...(session !== undefined && { session }),
    })
    return { ...bound, provider: pair.provider }
  }
  /** A pair as the session runs it: the flattened connection, bound. `session`: the conversation a story's calls name
   *  upstream (provider connection.ts `SESSION_HEADER`). */
  const resolve = (pair: Pair, onExchange?: CompileOptions["onExchange"], session?: string): Model =>
    resolveIn(currentSnapshot(), pair, onExchange, session)
  const activeDecisionConnectionIn = (
    s: ConfigSnapshot,
  ): { provider: DecisionProvider; config: DecisionConnection } | undefined => {
    const active = decisionActiveOf(s)
    if (!active) return undefined
    const p = decisionProvidersOf(s).get(active.provider)
    if (!p?.enabled || !p.models.includes(active.model)) return undefined
    return { provider: p, config: decisionConnectionOf(p, active.model) }
  }
  const boundDecisionIn = (
    s: ConfigSnapshot,
    onExchange?: CompileOptions["onExchange"],
    session?: string,
  ): BoundDecision | undefined => {
    const active = activeDecisionConnectionIn(s)
    if (!active) return undefined
    const { provider: p, config: c } = active
    // Resolve the vault key lazily so a broken connection is reported on the decision call.
    return {
      modelId: c.model.trim(),
      connection: JSON.stringify([p.id, c.format, c.url, c.exact, c.secret, c.model]),
      decide: (state, questions, options) =>
        Effect.suspend(() => {
          try {
            return connectDecisionIn(s, c, { onExchange, ...(session !== undefined && { session }) }).model.decide(
              state,
              questions,
              options,
            )
          } catch (cause) {
            if (!(cause instanceof ConnectionError)) throw cause
            return Effect.fail(modelError(cause))
          }
        }),
    }
  }
  /** The decision model as a run binds it, when the setting is on. */
  const boundDecision = (onExchange?: CompileOptions["onExchange"], session?: string): BoundDecision | undefined =>
    boundDecisionIn(currentSnapshot(), onExchange, session)
  const routeIn = (s: ConfigSnapshot, targetAgents: ResolvedAgents, agentId: string, work: string) => {
    const role = Object.hasOwn(targetAgents, agentId) ? targetAgents[agentId] : undefined
    if (!role) return undefined
    const pair = pinned ? undefined : resolveWork(role, work).settings.model
    if (pair) return routesOf(s).get(pair.provider)?.get(pair.model) ?? { tools: true }
    return env && { tools: env(envPhase(work)).tools !== false }
  }
  const executionIn = (s: ConfigSnapshot, targetAgents: ResolvedAgents) =>
    storyExecution({
      sandbox,
      agents: targetAgents,
      tools: (work) => routeIn(s, targetAgents, roleForWork(work, targetAgents).definition.id, work)?.tools ?? true,
    })
  const modelIn = (
    s: ConfigSnapshot,
    role: ResolvedAgent,
    work: string,
    onExchange?: CompileOptions["onExchange"],
    session?: string,
  ) => {
    const { agent, settings } = resolveWork(role, work)
    const pair = pinned ? undefined : settings.model
    if (pair) return resolveIn(s, pair, onExchange, session)
    if (!env) throw new NoModel({ agent, work })
    return env(envPhase(work), onExchange)
  }
  /** The model of a role's one work: the one that work names, none borrowed from another. */
  const model = (role: ResolvedAgent, work: string, onExchange?: CompileOptions["onExchange"], session?: string) =>
    modelIn(currentSnapshot(), role, work, onExchange, session)
  /** Freeze one coherent `ConfigSnapshot` at Run entry so every stage observes the exact same bindings and connections. */
  const freeze = (narrator?: StoryNarratorChoice, upstream?: string) => {
    const snap = captureSnapshot()
    const frozenAgents = withStoryNarrator(baseAgentsOf(snap), narrator)
    return {
      agents: frozenAgents,
      model: (phase: Phase, onExchange?: CompileOptions["onExchange"], task?: string) => {
        const { role, work } = workAtFor(frozenAgents, phase, task)
        return modelIn(snap, role, work, onExchange, upstream)
      },
      route: (agentId: string, work: string) => routeIn(snap, frozenAgents, agentId, work),
      hat: (id: string) => hatIn(snap, id),
      decision: (onExchange?: CompileOptions["onExchange"]) => boundDecisionIn(snap, onExchange, upstream),
      budget: budgetOf(snap),
      execution: executionIn(snap, frozenAgents),
    }
  }
  /** The roles and models a capability called alone runs on: each call as the role its work belongs to (or the
   *  one the call brought with settings of its own), on that work's model as a story's would be; or on `pair`, a model a
   *  provider here lists. The work's prompt, hat and effort stand on either. The keys stay here: a caller names, it never
   *  hands in. */
  const capabilityModels = ({ pair }: { pair?: Pair } = {}): RouteModels => {
    const decided = boundDecision()
    return {
      agents,
      model: (phase, task, _, brought) => {
        if (pair) return resolve(pair)
        if (brought && task) return model(brought, task)
        const { role, work } = workAt(phase, task)
        return model(role, work)
      },
      ...(decided && { decision: decided }),
      hat,
    }
  }
  /** A conversation's model: the one picked in it, or its role's chat work's (`own`, named when there is neither). A
   *  playground has no role, so it runs on what its player picked or on nothing. */
  const chatModel = (
    asked: Pair | undefined,
    onExchange?: CompileOptions["onExchange"],
    session?: string,
    own?: Pick<ResolvedWork, "agent" | "work">,
  ): { pair: Pair; model: Model } => {
    const pair = pinned ? undefined : asked
    const handed = pair?.provider === ProviderId.make("env")
    if (pair && !handed) return { pair, model: resolve(pair, onExchange, session) }
    const missing = () => new NoModel(own && { agent: own.agent, work: own.work })
    if (!env) throw missing()
    const model = env("direct", onExchange)
    const id = ModelId.make((typeof model.model === "string" ? model.model : model.model.modelId) || "env")
    if (pair && pair.model !== id) throw missing()
    return { pair: { provider: ProviderId.make("env"), model: id }, model }
  }
  /** A pair as an incident freezes it (runtime catalog/evidence.ts `RouteFacts`): the provider and model, the protocol,
   *  the endpoint's host, the connection's switches; never a key or a header. `effort`: what the call itself ran at,
   *  over the connection's own. The settings as they stand now, so read the moment the incident is opened. */
  const pairFacts = (pair: Pair | undefined, effort?: string): RouteFacts | undefined => {
    if (!pair) return undefined
    const ran = effort === undefined ? {} : { effort }
    try {
      const { p, m } = routedEntry(pair)
      const c = connection(p, m, secretOf(p.secret))
      let host: string | undefined
      try {
        host = new URL(c.endpoint.url).host
      } catch {}
      return {
        provider: pair.provider,
        model: pair.model,
        format: c.format,
        ...(host && { host }),
        ...(c.capabilities?.prefill !== undefined && { prefill: c.capabilities.prefill }),
        ...(c.capabilities?.tools !== undefined && { tools: c.capabilities.tools }),
        ...(c.capabilities?.reasoningBack !== undefined && { reasoningBack: c.capabilities.reasoningBack }),
        ...(c.effort !== undefined && { effort: c.effort }),
        ...ran,
      }
    } catch {
      return { provider: pair.provider, model: pair.model, ...ran } // the connection is broken: what the pair names
    }
  }
  const probes = connectionProbes({ providerOf, secretOf, decisionProviderOf, network, vaultSecrets })
  const listHats = (): Hat[] => data.hats.list().map(normalizeHatDelivery)
  const checkedHat = (value: unknown, decode = decodeHat) => {
    const h = normalizeHatDelivery(readInput(decode, value))
    const problem = hatToolProblem(h)
    if (problem) throw new InvalidRequest({ message: `hat "${h.name}": ${problem}` })
    return h
  }
  return {
    pinned,
    network,
    ...roles,
    agentsFor,
    freeze,
    routedEntry,
    secretOf,
    hat,
    checkedHat,
    model,
    chatModel,
    pairFacts,
    boundDecision,
    capabilityModels,
    capabilitiesOf,
    /** The model the prose is written on, for a person to read. */
    narrateModel: (): string | undefined => {
      const pair = resolveWork(agents()["builtin:narrator"], "narrate").settings.model
      if (!pair) return undefined
      const p = data.providers.get(pair.provider)
      return `${p?.name || pair.provider} / ${pair.model}`
    },
    hats: {
      list: listHats,
      put: (h: Hat, rev?: string): Hat[] => {
        const existing = data.hats.list()
        const hat = checkedHat(
          h,
          Schema.is(HatId)(h.id) || !existing.some((old) => old.id === h.id) ? decodeHat : decodeStoredHat,
        )
        return data.hats
          .putAndList({ ...hat, name: uniqueAssetName(existing, h.name, h.id) }, rev)
          .map(normalizeHatDelivery)
      },
      del: data.hats.del,
    },
    secrets: {
      list: () => data.secrets.list().map(secretView),
      add: (s: Omit<Secret, "id" | "type"> & { type?: Secret["type"] }) => {
        const made = { id: SecretId.make(crypto.randomUUID()), ...s, type: s.type ?? secretType(s.value) }
        data.secrets.put(made)
        return secretView(made)
      },
      set: (id: SecretId, s: { name: string; type?: Secret["type"]; value?: string }) => {
        const old = data.secrets.get(id)
        if (!old) throw new InvalidRequest({ message: `no secret ${id}` })
        const type = s.type ?? (s.value !== undefined ? secretType(s.value) : old.type)
        data.secrets.put({ ...old, name: s.name, type, ...(s.value !== undefined && { value: s.value }) })
      },
      del: data.secrets.del,
      value: (id: SecretId): string | undefined => data.secrets.get(id)?.value,
    },
    providers: {
      list: data.providers.list,
      get: data.providers.get,
      put: data.providers.put,
      del: data.providers.del,
      models: probes.models,
      test: probes.testProvider,
    },
    decision: {
      read: decisionSettings,
      list: data.decision.providers.list,
      get: data.decision.providers.get,
      put: (p: DecisionProvider): DecisionSettings => {
        data.decision.providers.put(p)
        return decisionSettings()
      },
      del: (id: ProviderId): DecisionSettings => {
        data.decision.providers.del(id)
        return decisionSettings()
      },
      setActive: (target: DecisionTarget | null): DecisionSettings => {
        if (target !== null) {
          const p = data.decision.providers.get(target.provider)
          if (!p) throw new InvalidRequest({ message: `no decision provider ${target.provider}` })
          if (!p.enabled) throw new InvalidRequest({ message: `decision provider "${p.name}": disabled` })
          if (!p.models.includes(target.model))
            throw new InvalidRequest({ message: `decision provider "${p.name}": no model ${target.model}` })
        }
        data.decision.active.write(target)
        return decisionSettings()
      },
      model: (o?: CompileOptions): BoundDecision => {
        const active = activeDecisionConnectionIn(currentSnapshot())
        if (!active) throw new InvalidRequest({ message: "decision model: not enabled" })
        return connectDecision(active.config, { fetch: network(active.config), ...o }).model
      },
      test: probes.testDecisionProvider,
    },
  }
}
