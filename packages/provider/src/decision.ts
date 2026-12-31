import { ModelId, ProviderId, SecretId } from "./ids.ts"
import { Schema } from "effect"
import { ProxySetting } from "./proxy.ts"

/** Wire protocols and gateways for dedicated decision models: default API base, appended endpoint path, and example model id. */
export const DECISION_FORMATS = {
  openrouter: {
    name: "OpenRouter Decisions",
    url: "https://openrouter.ai/api/v1",
    path: "/decisions",
    // oxlint-disable-next-line tavern/no-id-assertion -- built-in upstream model names accept any string.
    model: "cloudflare/clef-flash" as ModelId,
  },
  systemone: {
    name: "System One (Clef / Jev)",
    url: "https://api.typesafe.ai/v1",
    path: "/systemone",
    // oxlint-disable-next-line tavern/no-id-assertion -- built-in upstream model names accept any string.
    model: "jev-latest" as ModelId,
  },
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
} as const

export const DecisionFormat = Schema.Literals(["openrouter", "systemone", "google", "openai"])
export type DecisionFormat = typeof DecisionFormat.Type

export const DecisionProvider = Schema.Struct({
  id: ProviderId,
  name: Schema.String,
  enabled: Schema.Boolean,
  format: DecisionFormat,
  url: Schema.optionalKey(Schema.String),
  exact: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(SecretId),
  proxy: Schema.optionalKey(ProxySetting),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  models: Schema.Array(ModelId),
})
export type DecisionProvider = typeof DecisionProvider.Type

export const DecisionTarget = Schema.Struct({
  provider: ProviderId,
  model: ModelId,
})
export type DecisionTarget = typeof DecisionTarget.Type

export const DecisionSettings = Schema.Struct({
  providers: Schema.Array(DecisionProvider),
  active: Schema.NullOr(DecisionTarget),
})
export type DecisionSettings = typeof DecisionSettings.Type

/** Flat connection compiled for one decision call (a provider + one of its models). */
export interface DecisionConnection {
  readonly format: DecisionFormat
  readonly model: ModelId
  readonly url?: string
  readonly exact?: boolean
  readonly secret?: SecretId
  readonly proxy?: typeof ProxySetting.Type
  readonly headers?: Readonly<Record<string, string>>
}

export const decisionConnectionOf = (p: DecisionProvider, model: ModelId): DecisionConnection => ({
  format: p.format,
  model,
  ...(p.url !== undefined && { url: p.url }),
  ...(p.exact !== undefined && { exact: p.exact }),
  ...(p.secret !== undefined && { secret: p.secret }),
  ...(p.proxy !== undefined && { proxy: p.proxy }),
  ...(p.headers !== undefined && { headers: p.headers }),
})

/** Where a decision connection's requests go: a custom address verbatim when `exact`, else the format's path on the base,
 *  ahead of the base's own query. */
export const decisionUrl = (c: {
  readonly format: DecisionFormat
  readonly url?: string
  readonly exact?: boolean
}): string => {
  const custom = c.url?.trim()
  if (c.exact && custom) return custom
  const base = custom || DECISION_FORMATS[c.format].url
  const query = base.includes("?") ? base.slice(base.indexOf("?")) : ""
  return `${base.slice(0, base.length - query.length).replace(/\/+$/, "")}${DECISION_FORMATS[c.format].path}${query}`
}

export type DecisionProbe = import("./providers.ts").Probe & { model: string }
