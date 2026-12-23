import {
  compileNativeDecision,
  ConnectionError,
  decisionUrl,
  type CompileOptions,
  type DecisionConfig,
  type ModelEntry,
  type Provider,
  type Secret,
} from "@effect-tavern/provider"

export function modelEntry(p: Provider, id: ModelEntry["id"]) {
  const entry = p.models.find((m) => m.id === id)
  if (!entry) throw new ConnectionError({ code: "provider-no-model", message: `provider "${p.name}": no model ${id}` })
  return entry
}

export function decisionConnection(config: DecisionConfig, secret: Secret | undefined, options: CompileOptions) {
  return {
    model: compileNativeDecision(config, secret, options),
    url: decisionUrl(config),
  }
}
