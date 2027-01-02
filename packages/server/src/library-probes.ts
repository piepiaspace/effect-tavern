// Interactive provider model listing and connectivity probes (Settings → Providers & Decision Model).
import {
  bind,
  connection,
  decisionConnectionOf,
  listModels,
  mask,
  minEffort,
  ModelError,
  plan,
  probeDecision,
  replaceKnownSecrets,
  text,
  type Connection,
  type DecisionProvider,
  type Fetch,
  type Format,
  type ListedModel,
  type ModelEntry,
  type Probe,
  type Provider,
  type Secret,
  type Trace,
} from "@effect-tavern/provider"
import { ModelId, type SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect } from "effect"
import { decisionConnection, providerForFormatTest } from "./connections.ts"
import { InvalidRequest } from "./errors.ts"

/** How long a model has to answer a connection test. */
const PROBE_MS = 120_000

export const connectionProbes = ({
  providerOf,
  secretOf,
  decisionProviderOf,
  network,
  vaultSecrets,
}: {
  providerOf: (id: string) => Provider
  secretOf: (id?: SecretId) => Secret | undefined
  decisionProviderOf: (id: string) => DecisionProvider | undefined
  network: (c: { proxy?: string | false }) => Fetch
  vaultSecrets: () => readonly string[]
}) => {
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
  const formatFor = (p: Provider, formats: Format[] | undefined): Format | undefined =>
    formats && !formats.includes(p.defaultFormat) ? formats.find((f) => p.endpoints[f]?.url.trim()) : undefined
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
  return {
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
    testProvider: async (
      id: string,
      model?: string,
      options?: { readonly format?: Format; readonly endpoint?: Format },
    ): Promise<Probe[]> => {
      const p = providerOf(id)
      const probeModel = (c: Connection) =>
        probed([c.format], plan(c.format, c.endpoint, c.model).generate, async (onTrace) => {
          const bound = bind(c, { onTrace, fetch: network(c), secrets: vaultSecrets })
          const effort = minEffort(bound)
          const failed = await Effect.runPromise(
            text(bound, [{ role: "user", content: "Hi" }], {
              name: "probe",
              maxRetries: 0,
              timeout: { totalMs: PROBE_MS },
              ...(effort !== undefined && { effort }),
            }).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined })),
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
    testDecisionProvider: async (id: string, modelId: ModelId) => {
      const p = decisionProviderOf(id)
      if (!p) throw new InvalidRequest({ message: `no decision provider ${id}` })
      const c = decisionConnectionOf(p, modelId)
      let trace: (t: Trace) => void = () => {}
      const { model, url } = decisionConnection(c, secretOf(c.secret), {
        fetch: network(c),
        secrets: vaultSecrets,
        onTrace: (t: Trace) => trace(t),
      })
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
  }
}
