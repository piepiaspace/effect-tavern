// The models a caller hands in: a model it describes (an OpenAI-compatible, Anthropic or Gemini endpoint, its key and
// its model id), bound here as a connection is bound in a tavern (provider connection.ts), or one already bound.
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { Capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import type { CacheMode } from "@effect-tavern/provider/src/cache.ts"
import { bind, type Fetch } from "@effect-tavern/provider/src/connection.ts"
import { compileNativeDecision, type BoundDecision } from "@effect-tavern/provider/src/decide.ts"
import type { Effort } from "@effect-tavern/provider/src/call.ts"
import { normalize, type Format } from "@effect-tavern/provider/src/url.ts"
import { DECISION_FORMATS, type DecisionFormat } from "@effect-tavern/provider/src/decision.ts"
import { ModelId } from "@effect-tavern/provider/src/ids.ts"

export type { Model } from "@effect-tavern/provider/src/call.ts"
export type { BoundDecision } from "@effect-tavern/provider/src/decide.ts"

/** A model as a caller describes it: where it is served, in which wire format (`openai-compatible` when unsaid), its key
 *  and its id, and what the endpoint can do when its format's defaults do not hold. */
export interface ModelSpec {
  readonly format?: Format
  /** The endpoint's prefix (`https://api.example.com/v1`); a bare origin takes the format's default path. */
  readonly url: string
  readonly key: string
  readonly model: string
  readonly capabilities?: Partial<Capabilities>
  readonly headers?: Readonly<Record<string, string>>
  readonly effort?: Effort
  readonly maxOutputTokens?: number
  readonly cache?: CacheMode
  /** The fetch its requests go through: a proxy's, a test's (the platform's own when absent). */
  readonly fetch?: Fetch
}

/** A model described or already bound. */
export type ModelLike = Model | ModelSpec

/** A dedicated probability service used for pre-checks, separate from the language model for a stage. */
export interface DecisionSpec {
  readonly format: DecisionFormat
  readonly model?: string
  readonly key: string
  readonly url?: string
  readonly exact?: boolean
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: Fetch
}

const bound = new WeakMap<ModelSpec, Model>()

/** The model a call runs on: bound once per description. */
export const modelOf = (m: ModelLike): Model => {
  if (!("url" in m)) return m
  const known = bound.get(m)
  if (known) return known
  const format = m.format ?? "openai-compatible"
  const model = bind(
    {
      id: m.model,
      format,
      endpoint: normalize(format, m.url),
      credential: { type: "api_key", key: m.key },
      model: m.model,
      ...(m.capabilities && { capabilities: m.capabilities }),
      ...(m.headers && { headers: { ...m.headers } }),
      ...(m.effort !== undefined && { effort: m.effort }),
      ...(m.maxOutputTokens !== undefined && { maxOutputTokens: m.maxOutputTokens }),
      ...(m.cache !== undefined && { cache: m.cache }),
    },
    m.fetch && { fetch: m.fetch },
  )
  bound.set(m, model)
  return model
}

/** The decision model a call's pre-checks run on: a dedicated service description or an already-bound service. */
export const decisionOf = (d: DecisionSpec | BoundDecision): BoundDecision => {
  if ("decide" in d) return d
  return compileNativeDecision(
    {
      format: d.format,
      model: ModelId.make(d.model ?? DECISION_FORMATS[d.format].model),
      ...(d.url !== undefined && { url: d.url }),
      ...(d.exact !== undefined && { exact: d.exact }),
      ...(d.headers !== undefined && { headers: d.headers }),
    },
    { value: d.key },
    { fetch: d.fetch },
  )
}
