// A role's work names its model here and nothing else: its effort and Hat go on where it is opened (story-agents.ts
// `roleInvocation`). The host binds a connection only when the work runs.
import { resolveWork, type ResolvedAgent, type ResolvedWork } from "@effect-tavern/runtime/src/agents/index.ts"
import type { ResolvedAgents } from "@effect-tavern/runtime/src/story-agents.ts"
import { agentLibrary, envPhase } from "./library-agents.ts"
import { freezeConnections } from "./library-connections-freeze.ts"
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import {
  bind,
  capabilities,
  connection,
  ConnectionError,
  headerSecrets,
  probeDecision,
  replaceKnownSecrets,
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
import { decisionConnection, modelEntry, providerForFormatTest } from "./connections.ts"
import type { Data } from "./data.ts"
import { InvalidRequest } from "./errors.ts"
import { outbound } from "./proxy-host.ts"
import { readInput } from "./request-input.ts"

export const decodeHat = Schema.decodeUnknownSync(Hat)
/** A model handed in whole, for a work that names none: MODEL=fake's (dev.ts), a test's own. */
export type EnvModel = (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model

/** How long a model has to answer a connection test. */
const PROBE_MS = 120_000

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
  let networkCache: { version: number; value: string | false | undefined } | undefined
  const installProxy = () => {
    const version = data.configVersion()
    if (networkCache && networkCache.version === version) return networkCache.value
    const value = data.network.read() ?? undefined
    networkCache = { version, value }
    return value
  }
  let secretCache: { version: number; values: readonly string[] } | undefined
  /** All vault secrets and sensitive custom header values, cached per `configVersion` for outbound body redaction. */
  const vaultSecrets = (): readonly string[] => {
    const version = data.configVersion()
    if (secretCache && secretCache.version === version) return secretCache.values
    const values = [
      ...data.secrets.list().map((s) => s.value),
      ...data.providers.list().flatMap((p) => headerSecrets(p.headers)),
      ...headerSecrets(decision()?.headers),
    ]
    secretCache = { version, values }
    return values
  }
  /** The fetch a connection goes out through: its own proxy, else the install's (proxy-host.ts). */
  const network =
    (c: { proxy?: string | false }): Fetch =>
    (input, init) =>
      outbound(input, init, c.proxy ?? installProxy())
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
  const hat = (id: string) => {
    const found = data.hats.get(id)
    return found ? normalizeHatDelivery(found) : undefined
  }
  const roles = agentLibrary({ data, sandbox, env, pinned, hatOf: hat })
  const { agents, workAt, workAtFor } = roles
  const connectDecision = (config: DecisionConfig, options?: CompileOptions) =>
    decisionConnection(config, secretOf(config.secret), { fetch: network(config), secrets: vaultSecrets, ...options })
  /** Freeze providers, secrets, proxy, hats, decision, budget, and execution once at Run entry for `frozenAgents`. */
  const freeze = (frozenAgents: ResolvedAgents, upstream?: string) =>
    freezeConnections({
      providers: data.providers.list(),
      secrets: data.secrets.list(),
      vaultSecrets: vaultSecrets(),
      proxy: installProxy(),
      decisionConfig: decision(),
      budget: roles.budget(),
      hatOf: hat,
      frozenAgents,
      pinned,
      sandbox,
      env,
      upstream,
      modelEntry,
      workAtFor,
    })
  /** A pair as the session runs it: the flattened connection, bound. `session`: the conversation a story's calls name
   *  upstream (provider connection.ts `SESSION_HEADER`). */
  const resolve = (pair: Pair, onExchange?: CompileOptions["onExchange"], session?: string): Model => {
    const { p, m } = routedEntry(pair)
    const conn = connection(p, m, secretOf(p.secret))
    const bound = bind(conn, {
      onExchange,
      fetch: network(conn),
      secrets: vaultSecrets,
      ...(session !== undefined && { session }),
    })
    return { ...bound, provider: pair.provider }
  }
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
  /** The model of a role's one work: the one that work names, none borrowed from another. */
  const model = (role: ResolvedAgent, work: string, onExchange?: CompileOptions["onExchange"], session?: string) => {
    const { agent, settings } = resolveWork(role, work)
    const pair = pinned ? undefined : settings.model
    if (pair) return resolve(pair, onExchange, session)
    if (!env) throw new NoModel({ agent, work })
    return env(envPhase(work), onExchange)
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
    const secrets = vaultSecrets()
    const clean = (s: string) => mask(replaceKnownSecrets(s, secrets))
    return {
      formats,
      url: clean(sent),
      method,
      status,
      ms,
      ok: error === undefined,
      ...(code && { code: clean(code) }),
      ...(error !== undefined && { error: clean(error) }),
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
      /** Gone, off every work that wore it too. */
      del: data.hats.del,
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
      /** Written; a work's binding on a model it no longer lists is cleared (a disabled provider's pairs stay: it can be
       *  switched back on). */
      put: data.providers.put,
      /** Gone, off every work that ran on it: such a work has no model until the player picks one. */
      del: data.providers.del,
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
       *  on one address share a probe, sent under the default format's auth), the default's first. Optional `format` /
       *  `endpoint` test a different wire protocol on one of the provider's saved endpoints without accepting any
       *  caller-supplied URL. */
      test: async (
        id: string,
        model?: string,
        options?: { readonly format?: Format; readonly endpoint?: Format },
      ): Promise<Probe[]> => {
        const p = providerOf(id)
        const probeModel = (c: Connection) =>
          probed([c.format], plan(c.format, c.endpoint, c.model).generate, async (onTrace) => {
            const failed = await Effect.runPromise(
              utilityText(
                bind(c, { onTrace, fetch: network(c), secrets: vaultSecrets }),
                [{ role: "user", content: "Hi" }],
                { name: "probe", timeout: { totalMs: PROBE_MS } }, // a test has no Stop: it says itself when nothing answers
              ).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined })),
            )
            if (failed) throw failed
          })
        if (options?.format !== undefined || options?.endpoint !== undefined) {
          const { provider: testProvider, format: targetFormat } = providerForFormatTest(p, model, options)
          if (model !== undefined) {
            const entry = p.models.find((m) => m.id === model)
            const c = connection(
              testProvider,
              entry ? { ...entry, format: targetFormat } : { id: ModelId.make(model), format: targetFormat },
              secretOf(p.secret),
            )
            return [await probeModel(c)]
          }
          const c = connection(testProvider, { id: ModelId.make(""), format: targetFormat }, secretOf(p.secret))
          return [
            await probed([targetFormat], plan(c.format, c.endpoint).models, (onTrace) =>
              listModels(c, { onTrace, fetch: network(c) }),
            ),
          ]
        }
        if (model !== undefined) {
          const c = probe(id, p.models.find((m) => m.id === model) ?? { id: ModelId.make(model) })
          return [await probeModel(c)]
        }
        return Promise.all(
          listings(id).map((g) =>
            probed(g.formats, g.url, (onTrace) => listModels(g.c, { onTrace, fetch: network(g.c) })),
          ),
        )
      },
    },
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
            probeDecision(model).pipe(
              Effect.timeout(PROBE_MS),
              Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }),
            ),
          )
          if (failed) throw failed
        })
        return { ...result, model: model.modelId }
      },
    },
  }
}
