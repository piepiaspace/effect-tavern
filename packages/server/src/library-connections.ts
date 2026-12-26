// The install's connections: the providers and the vault's keys, the routing row that pairs each stage with a
// (provider, model) and the hat it wears, and the decision model; and what they resolve to, read from the tables on
// every call so an edit is in force from the next request: the model a stage runs on (the routing row's pair, the
// stage's own, the secondary or the default, runtime stage-route.ts; a stage the row does not name runs on the
// environment's model, dev.ts, and `pinned` puts that over the row, MODEL=fake), the recent transcript's budget the
// player's ceiling makes, and the probes a settings page sends. A pair that does not resolve (provider gone, disabled,
// no key, no endpoint) fails that request naming the provider. A hat is the player's, worn where the routing puts it
// (`Routing.hat`, `secondaryHat`, `stageHats`): deleting one takes it off the routing (`pruneHat`), and a provider's
// delete or a model it no longer lists takes its pairs off.
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import {
  bind,
  capabilities,
  connection,
  ConnectionError,
  probeDecision,
  type CompileOptions,
  type DecisionConfig,
  type BoundDecision,
  listModels,
  plan,
  utilityText,
  secretType,
  secretView,
  type Connection,
  type Format,
  type ListedModel,
  type Model,
  type ModelEntry,
  type Probe,
  type Provider,
  type Secret,
  type Trace,
} from "@effect-tavern/provider"
import { mask, modelError, ModelError } from "@effect-tavern/provider"
/** No pair for the stage and no environment model. Its `code` rides the stream's `error` event (serve.ts), so the client
 *  offers its way into Settings → 默认模型 without reading the message; a pair with no connection (providers.ts
 *  `ConnectionError`) rides it the same way, into Settings → 服务商, and every other failure by its fault code. */
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { APP_DEFAULT_RECENT_TOKENS, windowBudget, type WindowBudget } from "@effect-tavern/runtime/src/budget.ts"
import type { RouteModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { Hat, hatToolProblem, normalizeHatDelivery } from "@effect-tavern/runtime/src/fragment.ts"
import { HatId, ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { RouteFacts } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import type { Pair, Phase, RouteStage, Routing } from "@effect-tavern/runtime/src/session.ts"
import { stageHat, stagePair } from "@effect-tavern/runtime/src/stage-route.ts"
import { Effect, Schema } from "effect"
import { decodeStoredHat } from "./checkpoint.ts"
import { decisionConnection, modelEntry } from "./connections.ts"
import type { Data } from "./data.ts"
import { InvalidRequest } from "./errors.ts"
import { outbound } from "./proxy-host.ts"
import { readInput } from "./request-input.ts"

export const decodeHat = Schema.decodeUnknownSync(Hat)
/** The environment's model for a stage the routing row does not name (dev.ts). */
export type EnvModel = (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model

export const connections = ({ data, env, pinned }: { data: Data; env: EnvModel | undefined; pinned: boolean }) => {
  /** The recent transcript's budget (runtime budget.ts) off the routing row's ceiling, the app's default when it keeps
   *  none: the player's alone, whatever model narrate runs on. The routing row as the caller read it. */
  const budgetIn = (r: Routing): WindowBudget =>
    windowBudget({ install: r.budget, defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  let networkCache: { version: number; value: string | false | undefined } | undefined
  const installProxy = () => {
    const version = data.configVersion()
    if (networkCache && networkCache.version === version) return networkCache.value
    const value = data.network.read() ?? undefined
    networkCache = { version, value }
    return value
  }
  /** The fetch a connection goes out through: its own proxy, else the install's (proxy-host.ts). */
  const network =
    (c: { proxy?: string | false }): Fetch =>
    (input, init) =>
      outbound(input, init, c.proxy ?? installProxy())
  let routingCache: { version: number; value: Routing; budget: WindowBudget; lookupTools?: boolean } | undefined
  const routingEntry = () => {
    const version = data.configVersion()
    if (routingCache && routingCache.version === version) return routingCache
    const value = (data.routing.read() as Routing | undefined) ?? {}
    routingCache = { version, value, budget: budgetIn(value) }
    return routingCache
  }
  const routing = (): Routing => routingEntry().value
  const providerOf = (id: string): Provider => {
    const p = data.providers.get(id)
    if (!p) throw new ConnectionError({ code: "provider-missing", message: `no provider ${id}` })
    return p
  }
  const secretOf = (id?: SecretId) => (id === undefined ? undefined : data.secrets.get(id))
  const decision = (): DecisionConfig | undefined => data.decision.read() as DecisionConfig | undefined
  const routedEntry = (pair: Pair) => {
    const p = providerOf(pair.provider)
    return { p, m: modelEntry(p, pair.model) }
  }
  /** What a routed entry can do, by its settings alone: a connection that would refuse a send still says it. */
  const capabilitiesOf = ({ p, m }: ReturnType<typeof routedEntry>) =>
    capabilities({ format: m.format ?? p.defaultFormat, capabilities: m.capabilities })
  /** Whether a stage's model can call tools; one that cannot be found counts as able, and its call says what is missing. */
  const takesTools = (phase: Phase): boolean => {
    const pair = stagePair(activeRouting(), phase)
    if (!pair) return env?.(phase).tools !== false
    try {
      return capabilitiesOf(routedEntry(pair)).tools
    } catch (e) {
      if (!(e instanceof ConnectionError)) throw e
      return true
    }
  }
  const connectDecision = (config: DecisionConfig, options?: CompileOptions) =>
    decisionConnection(config, secretOf(config.secret), { fetch: network(config), ...options })
  /** A pair as the session runs it: the flattened connection, bound, wearing the routing's hat. `session`: the
   *  conversation a story's calls name upstream (provider connection.ts `SESSION_HEADER`). */
  const resolve = (
    pair: Pair,
    hatId: string | undefined,
    onExchange?: CompileOptions["onExchange"],
    session?: string,
  ): Model => {
    const { p, m } = routedEntry(pair)
    const conn = connection(p, m, secretOf(p.secret))
    return bind(hatId !== undefined ? { ...conn, hat: hatId } : conn, {
      onExchange,
      fetch: network(conn),
      ...(session !== undefined && { session }),
    })
  }
  const activeRouting = () => (pinned ? {} : routing())
  /** The decision model as a run binds it, when the setting is on. */
  const boundDecision = (onExchange?: CompileOptions["onExchange"], session?: string): BoundDecision | undefined => {
    const c = decision()
    if (!c?.enabled) return undefined
    // Resolve the vault key lazily so a broken connection is reported on the decision call.
    return {
      modelId: c.model.trim(),
      connection: JSON.stringify([c.driver, c.url, c.secret]),
      decide: (state, questions, options) =>
        Effect.suspend(() => {
          try {
            return connectDecision(c, { onExchange, ...(session !== undefined && { session }) }).model.decide(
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
  /** The models a capability called alone runs on: each call on its stage's route, as a story's would be; every call
   *  on the route of the stage `route` names; or every call on `pair`, a model a provider here lists (wearing the
   *  routing's hat for the stage). The keys stay here: a caller names, it never hands in. */
  const capabilityModels = ({ route, pair }: { route?: Phase; pair?: Pair } = {}): RouteModels => {
    const decided = boundDecision()
    return {
      model: (phase) => (pair ? resolve(pair, stageHat(activeRouting(), route ?? phase)) : model(route ?? phase)),
      ...(decided && { decision: decided }),
      hat,
    }
  }
  /** The model a free chat runs on (runtime chat-session.ts `ChatModels`): the pair the conversation names, else the
   *  main model (the routing's default, never a stage's); the environment's model where nothing is routed, and over
   *  everything under MODEL=fake (`pinned`), named `env` and its own id. A chat wears no routing hat. Its title is asked
   *  of the secondary model the same way. `session`: the conversation its calls name upstream. Throws `NoModel`, or
   *  `ConnectionError` naming a pair that does not resolve. */
  const chatModel = (
    asked: Pair | undefined,
    onExchange?: CompileOptions["onExchange"],
    session?: string,
  ): { pair: Pair; model: Model } => {
    const pair = pinned ? undefined : (asked ?? routing().default)
    if (pair?.provider === ProviderId.make("env")) {
      if (!env) throw new NoModel()
      const model = env("direct", onExchange)
      const id = typeof model.model === "string" ? model.model : model.model.modelId
      if (pair.model !== ModelId.make(id || "env")) throw new NoModel()
      return { pair, model }
    }
    if (pair) return { pair, model: resolve(pair, undefined, onExchange, session) }
    if (!env) throw new NoModel()
    const model = env("direct", onExchange)
    const id = typeof model.model === "string" ? model.model : model.model.modelId
    return { pair: { provider: ProviderId.make("env"), model: ModelId.make(id || "env") }, model }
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
  /** The route a stage runs on, as the routing has it now. */
  const routeFacts = (phase: Phase): RouteFacts | undefined => pairFacts(stagePair(activeRouting(), phase))
  const model = (phase: RouteStage, onExchange?: CompileOptions["onExchange"], session?: string): Model => {
    const r = activeRouting()
    const pair = stagePair(r, phase)
    if (pair) return resolve(pair, stageHat(r, phase), onExchange, session)
    if (!env) throw new NoModel()
    return env(phase === "author" ? "record" : phase, onExchange)
  }
  /** The routing row without the pairs `keep` refuses; written only when something went. */
  const prune = (keep: (pair: Pair) => boolean) => {
    const r = routing()
    const stages = Object.entries(r.stages ?? {}).filter(([, v]) => v && keep(v))
    const { default: main, secondary, stages: _, ...rest } = r
    const lost =
      (main && !keep(main)) || (secondary && !keep(secondary)) || stages.length !== Object.keys(r.stages ?? {}).length
    if (!lost) return
    data.routing.write({
      ...rest,
      ...(main && keep(main) && { default: main }),
      ...(secondary && keep(secondary) && { secondary }),
      ...(r.stages && { stages: Object.fromEntries(stages) }),
    })
  }
  /** Clear a deleted hat id from the routing row; written only when it was referenced. */
  const pruneHat = (id: string) => {
    const r = routing()
    const stageHats = Object.entries(r.stageHats ?? {}).filter(([, v]) => v !== id)
    const { hat, secondaryHat, stageHats: _, ...rest } = r
    const lost = hat === id || secondaryHat === id || stageHats.length !== Object.keys(r.stageHats ?? {}).length
    if (!lost) return
    data.routing.write({
      ...rest,
      ...(hat !== undefined && hat !== id && { hat }),
      ...(secondaryHat !== undefined && secondaryHat !== id && { secondaryHat }),
      ...(stageHats.length > 0 && { stageHats: Object.fromEntries(stageHats) }),
    })
  }
  /** A provider probed whether or not it is enabled (the player tests before switching it on), on a model entry of its
   *  own or a bare id, with the one fetch traced. */
  const probe = (id: string, m: ModelEntry) => {
    const p = providerOf(id)
    return connection({ ...p, enabled: true }, m, secretOf(p.secret))
  }
  /** One request through `c` as a Probe: the fetch's trace (the last one, when ai-sdk retried; status 0 when nothing
   *  answered), or `url` with status 0 when it never got to a fetch. `code` is the first socket error code down the
   *  cause chain (ai-sdk wraps the fetch error, call.ts wraps that). */
  const probed = async (
    formats: Format[],
    url: string,
    go: (onTrace: (t: Trace) => void) => Promise<unknown>,
  ): Promise<Probe> => {
    let trace: Trace | undefined
    const onTrace = (t: Trace) => void (trace = t)
    let error: string | undefined
    let code: string | undefined
    try {
      await go(onTrace)
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      for (let x: unknown = e, i = 0; x instanceof Error && i < 6; x = x.cause, i++) {
        const c = (x as { code?: unknown }).code
        if (typeof c === "string" && c) {
          code = c
          break
        }
      }
    }
    const { url: sent, method, status, ms } = trace ?? { url, method: "GET", status: 0, ms: 0 }
    return {
      formats,
      url: sent,
      method,
      status,
      ms,
      ok: error === undefined,
      ...(code && { code }),
      ...(error !== undefined && { error }),
    }
  }
  /** The format a listed model goes under, when the listing says it is not on the provider's default protocol and an
   *  endpoint the provider has is on one it names; otherwise none (the default, or nothing known). */
  const formatFor = (p: Provider, formats: Format[] | undefined): Format | undefined =>
    formats && !formats.includes(p.defaultFormat) ? formats.find((f) => p.endpoints[f]?.url.trim()) : undefined
  /** Where a provider lists models: one group per distinct listing URL over every endpoint it has (two formats on
   *  one address are one group, under the default format's auth), the default's first. What the listing and the
   *  connectivity probe both walk, so they never disagree on which endpoints exist. Throws on a bad configuration. */
  const listings = (id: string): Array<{ url: string; formats: Format[]; c: Connection }> => {
    const p = providerOf(id)
    const formats = (Object.keys(p.endpoints) as Format[]).filter((f) => p.endpoints[f]?.url.trim())
    const ordered = [p.defaultFormat, ...formats.filter((f) => f !== p.defaultFormat)]
    const byUrl = new Map<string, { url: string; formats: Format[]; c: Connection }>()
    for (const f of ordered) {
      const c = probe(id, { id: ModelId.make(""), format: f })
      const url = plan(c.format, c.endpoint).models
      const g = byUrl.get(url) ?? { url, formats: [], c }
      g.formats.push(f)
      byUrl.set(url, g)
    }
    return [...byUrl.values()]
  }
  const listHats = (): Hat[] => data.hats.list().map(normalizeHatDelivery)
  const hat = (id: string) => {
    const found = data.hats.get(id)
    return found ? normalizeHatDelivery(found) : undefined
  }
  const checkedHat = (value: unknown, decode = decodeHat) => {
    const h = normalizeHatDelivery(readInput(decode, value))
    const problem = hatToolProblem(h)
    if (problem) throw new InvalidRequest({ message: `hat "${h.name}": ${problem}` })
    return h
  }
  return {
    pinned,
    network,
    activeRouting,
    routedEntry,
    secretOf,
    hat,
    checkedHat,
    model,
    chatModel,
    pairFacts,
    routeFacts,
    boundDecision,
    capabilityModels,
    budgetIn,
    /** The budget as the routing row holds it now, cached per configVersion. */
    budget: (): WindowBudget => routingEntry().budget,
    /** Whether lookup's model can call tools, cached with the routing. */
    lookupTools: (): boolean => (routingEntry().lookupTools ??= takesTools("lookup")),
    capabilitiesOf,
    /** The install's default model as the routing has it, "provider / model" (the narrate stage's when no default is
     *  set); none when nothing is routed. Never throws: a pair whose provider is gone still names its ids. */
    defaultModel: (): string | undefined => {
      const r = routing()
      const pair = r.default ?? r.stages?.narrate
      if (!pair) return undefined
      const p = data.providers.get(pair.provider)
      return `${p?.name || pair.provider} / ${pair.model}`
    },
    hats: {
      list: listHats,
      /** Written under a name no other hat holds (library.ts `uniqueAssetName`): a colliding one is numbered, the same
       *  hat rewritten keeps its own. A delivery tool name not every model accepts is refused in plain words. */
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
      del: (id: string) => {
        data.hats.del(id)
        pruneHat(id)
      },
    },
    /** The vault as the wire lists it: never a value (that is `value`, one key on request). A provider naming a deleted secret has no key. */
    secrets: {
      list: () => data.secrets.list().map(secretView),
      /** The type is the caller's (the vault's own menu), else read off the key (`secretType`). */
      add: (s: Omit<Secret, "id" | "type"> & { type?: Secret["type"] }) => {
        const made = { id: SecretId.make(crypto.randomUUID()), ...s, type: s.type ?? secretType(s.value) }
        data.secrets.put(made)
        return secretView(made)
      },
      /** A name or type changed, and the value when one is given (a retyped key); the hint follows it, and so does
       *  the type when the caller gave none: the key says what it is. */
      set: (id: SecretId, s: { name: string; type?: Secret["type"]; value?: string }) => {
        const old = data.secrets.get(id)
        if (!old) throw new InvalidRequest({ message: `no secret ${id}` })
        const type = s.type ?? (s.value !== undefined ? secretType(s.value) : old.type)
        data.secrets.put({ ...old, name: s.name, type, ...(s.value !== undefined && { value: s.value }) })
      },
      del: data.secrets.del,
      /** The one key that leaves: GET /secrets/<id>/value, the owner's reveal or copy. */
      value: (id: SecretId): string | undefined => data.secrets.get(id)?.value,
    },
    providers: {
      list: data.providers.list,
      get: data.providers.get,
      /** Written; a routing pair on a model it no longer lists is cleared (a disabled provider's pairs stay: it can be
       *  switched back on). */
      put: (p: Provider, rev?: string) => {
        data.providers.put(p, rev)
        prune((pair) => pair.provider !== p.id || p.models.some((m) => m.id === pair.model))
      },
      /** Gone, and from the routing: a stage that ran on it follows the default again, or the environment's model. */
      del: (id: ProviderId) => {
        data.providers.del(id)
        prune((pair) => pair.provider !== id)
      },
      /** The provider's model list from every endpoint it has (`listings`), merged by id in listing order, each with
       *  the format it goes under when it is off the default (`formatFor`). A model's formats are what its listing
       *  says (`supported_endpoints`), else the formats of the endpoint that listed it: a model only the OpenAI host
       *  lists goes under openai-compatible without the gateway's field. A listing that fails is left out while
       *  another answers (the connectivity tag names it); all failing is the first's error. Read only: the sync
       *  drawer writes the format into the entries it adds, and offers to on the ones already there. */
      models: async (id: string): Promise<ListedModel[]> => {
        const p = providerOf(id)
        const groups = listings(id)
        const got = await Promise.allSettled(groups.map((g) => listModels(g.c, { fetch: network(g.c) })))
        const merged = new Map<ModelId, Format[]>()
        got.forEach((r, i) => {
          if (r.status !== "fulfilled") return
          for (const m of r.value) {
            const formats = m.formats ?? groups[i].formats
            merged.set(ModelId.make(m.id), [...new Set([...(merged.get(ModelId.make(m.id)) ?? []), ...formats])])
          }
        })
        if (!merged.size) {
          const failed = got.find((r) => r.status === "rejected")
          if (failed) {
            const cause: unknown = failed.reason
            const message = cause instanceof Error ? cause.message : String(cause)
            throw new ModelError({ message, cause, fault: { code: "upstream", message: mask(message) } })
          }
        }
        return [...merged].map(([id, formats]) => {
          const format = formatFor(p, formats)
          return { id, ...(format && { format }) }
        })
      },
      /** Minimal requests, each a Probe (a completed probe is one whatever it found; what throws here is the provider's
       *  configuration: no key, no endpoint, a bad URL). With a model, one single-shot `utilityText` request for a
       *  short answer using the model's format and lowest safe reasoning effort (no ceiling beyond the entry's own).
       *  Without, the listing from every endpoint the provider has: one request per distinct listing URL (two formats
       *  on one address share a probe, sent under the default format's auth), the default's first. */
      test: async (id: string, model?: string): Promise<Probe[]> => {
        const p = providerOf(id)
        if (model !== undefined) {
          const c = probe(id, p.models.find((m) => m.id === model) ?? { id: ModelId.make(model) })
          return [
            await probed([c.format], plan(c.format, c.endpoint, c.model).generate, async (onTrace) => {
              const failed = await Effect.runPromise(
                utilityText(bind(c, { onTrace, fetch: network(c) }), [{ role: "user", content: "Hi" }], {
                  name: "probe",
                }).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined })),
              )
              if (failed) throw failed
            }),
          ]
        }
        return Promise.all(
          listings(id).map((g) =>
            probed(g.formats, g.url, (onTrace) => listModels(g.c, { onTrace, fetch: network(g.c) })),
          ),
        )
      },
    },
    routing: { read: routing, write: data.routing.write },
    decision: {
      read: decision,
      write: (c: DecisionConfig) => data.decision.write(c),
      /** The model, when it is switched on and has what it needs; what is missing throws, naming it. */
      model: (o?: CompileOptions): BoundDecision => {
        const c = decision()
        if (!c?.enabled) throw new InvalidRequest({ message: "decision model: not enabled" })
        return connectDecision(c, { fetch: network(c), ...o }).model
      },
      /** One minimal real request (a yes/no question about one word) as a Probe, enabled or not; a 400's worth of
       *  configuration (nothing saved, no key, no model) throws instead. */
      test: async () => {
        const c = decision()
        if (!c) throw new InvalidRequest({ message: "decision model: not configured" })
        let trace: (t: Trace) => void = () => {}
        const { model, url } = connectDecision(c, { fetch: network(c), onTrace: (t: Trace) => trace(t) })
        const result = await probed([], url, async (onTrace) => {
          trace = onTrace
          const failed = await Effect.runPromise(
            probeDecision(model).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined })),
          )
          if (failed) throw failed
        })
        return { ...result, model: model.modelId }
      },
    },
  }
}
