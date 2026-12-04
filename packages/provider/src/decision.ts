export { DRIVERS, decisionUrl, type Driver } from "./decision-drivers.ts"
import { ModelId, ProviderId, SecretId } from "./ids.ts"
// Browser-safe configuration. An LLM target always names a specific provider and model.
import { Schema } from "effect"
import { ProxySetting } from "./proxy.ts"

export const NativeDecisionConfig = Schema.Struct({
  mode: Schema.Literal("native"),
  enabled: Schema.Boolean,
  driver: Schema.Literals(["google", "openai", "typesafe"]),
  model: ModelId,
  url: Schema.optionalKey(Schema.String), // the API base the driver appends its path to; unset = the driver's own
  secret: Schema.optionalKey(SecretId), // a secret id; none = no key
  proxy: Schema.optionalKey(ProxySetting),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type NativeDecisionConfig = typeof NativeDecisionConfig.Type
export const LlmDecisionConfig = Schema.Struct({
  mode: Schema.Literal("llm"),
  enabled: Schema.Boolean,
  target: Schema.Struct({ provider: ProviderId, model: ModelId }),
})
export const DecisionConfig = Schema.Union([NativeDecisionConfig, LlmDecisionConfig])
export type LlmDecisionConfig = typeof LlmDecisionConfig.Type
export type DecisionConfig = typeof DecisionConfig.Type
export type DecisionProbe = import("./providers.ts").Probe & { mode: DecisionConfig["mode"]; model: string }
