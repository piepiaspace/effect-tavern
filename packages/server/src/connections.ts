import {
  bind,
  compileLlmDecision,
  compileNativeDecision,
  connection,
  ConnectionError,
  decisionUrl,
  plan,
  type CompileOptions,
  type DecisionConfig,
  type Fetch,
  type ModelEntry,
  type Provider,
  type Secret,
} from "@effect-tavern/provider"

export function modelEntry(p: Provider, id: ModelEntry["id"]) {
  const entry = p.models.find((m) => m.id === id)
  if (!entry) throw new ConnectionError({ code: "provider-no-model", message: `provider "${p.name}": no model ${id}` })
  return entry
}

/** A calibration dry run needs only the service's name and route. Binding reads the key and resolves the model. */
export function decisionConnection(
  config: DecisionConfig,
  source: {
    providerOf: (id: Provider["id"]) => Provider
    secretOf: (id?: Secret["id"]) => Secret | undefined
    network: (c: Pick<Provider, "proxy">) => Fetch
  },
) {
  if (config.mode === "native") {
    const fetch = source.network(config)
    return {
      name: `${config.driver} ${config.model}`,
      fetch,
      connect: (options?: CompileOptions) => ({
        model: compileNativeDecision(config, source.secretOf(config.secret), { fetch, ...options }),
        url: decisionUrl(config),
      }),
    }
  }
  const p = source.providerOf(config.target.provider)
  const fetch = source.network(p)
  return {
    name: `${p.name} ${config.target.model}`,
    fetch,
    connect: (options?: CompileOptions) => {
      const c = connection(p, modelEntry(p, config.target.model), source.secretOf(p.secret))
      return {
        model: compileLlmDecision(bind(c, { fetch, ...options })),
        url: plan(c.format, c.endpoint, c.model).generate,
      }
    },
  }
}
