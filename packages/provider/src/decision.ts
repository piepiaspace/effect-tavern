import { ModelId, ProviderId, SecretId } from "./ids.ts"
// Browser-safe configuration. An LLM target always names a specific provider and model.
import { Schema } from "effect"
import { ProxySetting } from "./proxy.ts"

/** Who serves it: each driver is one API shape, with the address and model a blank config falls back to, and the path
 *  its SDK appends to the address. */
export const DRIVERS = {
  google: {
    name: "Google Gemini Decisions",
    url: "https://generativelanguage.googleapis.com/v1beta",
    path: "/decisions",
    // oxlint-disable-next-line tavern/no-id-assertion -- built-in upstream model names accept any string.
    model: "gemini-decision-1" as ModelId,
  },
  openai: {
    name: "OpenAI Decisions",
    url: "https://api.openai.com/v1",
    path: "/decisions",
    // oxlint-disable-next-line tavern/no-id-assertion -- built-in upstream model names accept any string.
    model: "gpt-6-luna" as ModelId,
  },
  typesafe: {
    name: "TypeSafe Jev",
    url: "https://api.typesafe.ai/v1",
    path: "/systemone",
    // oxlint-disable-next-line tavern/no-id-assertion -- built-in upstream model names accept any string.
    model: "jev-latest" as ModelId,
  },
} as const

export type Driver = keyof typeof DRIVERS

/** The address a config's requests go to: what the settings page shows and a probe that never reached a fetch reports. */
export const decisionUrl = (c: Pick<NativeDecisionConfig, "driver" | "url">): string =>
  `${(c.url?.trim() || DRIVERS[c.driver].url).replace(/\/+$/, "")}${DRIVERS[c.driver].path}`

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
