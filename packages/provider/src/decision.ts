export { DRIVERS, decisionUrl, type Driver } from "./decision-drivers.ts"
import { ModelId, SecretId } from "./ids.ts"
// A decision model is a second kind of model, beside the language models of providers.ts: it takes one text and typed
// questions (yes/no, pick one, rate on a rubric) and answers with probabilities, generating no text. It has its own
// connection because it is its own service: a relay or gateway that serves chat rarely serves decisions, a decision
// model has nothing a language model is configured with (hat, effort, output cap, context, capabilities), and it must
// never appear where a stage's model is picked. One per install, optional; the key is a vault secret like a provider's.
// No ai-sdk here: the client imports these types (decide.ts is the call).
import { Schema } from "effect"
import { ProxySetting } from "./proxy.ts"

export const DecisionConfig = Schema.Struct({
  enabled: Schema.Boolean,
  driver: Schema.Literals(["google", "openai", "typesafe"]),
  model: ModelId,
  url: Schema.optionalKey(Schema.String), // the API base the driver appends its path to; unset = the driver's own
  secret: Schema.optionalKey(SecretId), // a secret id; none = no key
  proxy: Schema.optionalKey(ProxySetting),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type DecisionConfig = typeof DecisionConfig.Type
