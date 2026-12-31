import { createGoogleGenerativeAI } from "@ai-sdk/google"
import { createOpenAI } from "@ai-sdk/openai"
import { createTypeSafeAi } from "@ai-sdk/typesafe-ai"
import { createOpenRouter } from "@openrouter/ai-sdk-provider"
import { experimental_decide, Experimental_DecisionRefusalError, type Experimental_DecisionModel } from "ai"
import { Effect, Schema } from "effect"
import { observedError } from "./call.ts"
import { fetchFor, providerFetch, SESSION_HEADER, type CompileOptions, type Fetch } from "./connection.ts"
import { decisionUrl, type DecisionConnection, type DecisionFormat } from "./decision.ts"
import { causes, modelError, readFault, type ModelError, type Usage } from "./fault.ts"
import { observe } from "./exchange.ts"
import { ConnectionError, type Secret } from "./providers.ts"
import { headerSecrets } from "./redact.ts"

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [k: string]: JsonValue }
export type DecisionStatePart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "json"; readonly value: JsonValue }
export type DecisionState = string | { readonly [k: string]: JsonValue } | readonly DecisionStatePart[]

export type BooleanQuestion = {
  readonly type: "boolean"
  readonly instructions: string
  readonly criteria?: { readonly true?: string; readonly false?: string }
}
export type ChoiceQuestion<O extends string = string> = {
  readonly type: "choice"
  readonly instructions: string
  readonly criteria: Readonly<Record<O, string | null>>
}
export type ScoreQuestion = {
  readonly type: "score"
  readonly instructions: string
  readonly criteria: readonly [string, string, ...string[]]
}
export type Question = BooleanQuestion | ChoiceQuestion | ScoreQuestion
export type BooleanAnswer = { readonly type: "boolean"; readonly probability: number; readonly confidence?: number }
export type ChoiceAnswer<O extends string = string> = {
  readonly type: "choice"
  readonly choice: O
  readonly probabilities?: Readonly<Record<O, number>>
  readonly confidence?: number
}
export type ScoreAnswer = {
  readonly type: "score"
  readonly score: number
  readonly scale: number
  readonly normalized: number
  readonly probabilities?: Readonly<Record<string, number>>
  readonly confidence?: number
}
export type DecisionAnswer = BooleanAnswer | ChoiceAnswer | ScoreAnswer
export type AnswerOf<Q extends Question> = Q extends BooleanQuestion
  ? BooleanAnswer
  : Q extends ChoiceQuestion<infer O>
    ? ChoiceAnswer<O>
    : ScoreAnswer
export type Questions = Readonly<Record<string, Question>>
export interface DecisionResult<Q extends Questions = Questions> {
  readonly answers: { readonly [K in keyof Q]: AnswerOf<Q[K]> }
  readonly usage: Usage
}
export interface BoundDecision {
  readonly modelId: string
  /** What tells this connection from another that serves a model of the same id. */
  readonly connection?: string
  decide<const Q extends Questions>(
    state: DecisionState,
    questions: Q,
    options?: { readonly maxRetries?: number },
  ): Effect.Effect<DecisionResult<Q>, ModelError>
}

const FACTORY = {
  google: createGoogleGenerativeAI,
  openai: createOpenAI,
  systemone: createTypeSafeAi,
} as const

/** Every format's request goes to `decisionUrl`: the address the settings page shows is the one asked, whatever path
 *  its SDK would have built. */
const routeFetch =
  (inner: Fetch, url: string): Fetch =>
  (input, init) =>
    input instanceof Request ? inner(new Request(url, input), init) : inner(url, init)

/** Cloudflare serves Clef at its own REST address (`/ai/run/@cf/cloudflare/clef`), which answers every model in the API's
 *  envelope, `{result, success, errors, messages}`: the System One answer is its `result`. */
const unwrapResult =
  (inner: Fetch): Fetch =>
  async (input, init) => {
    const response = await inner(input, init)
    if (!response.ok) return response
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => undefined)
    const inside = field(body, "result")
    return field(body, "answers") === undefined && field(inside, "answers") !== undefined
      ? Response.json(inside, { status: response.status })
      : response
  }

type DecideOptions = Parameters<Extract<Experimental_DecisionModel, { doDecide: unknown }>["doDecide"]>[0]

/** The state as System One documents it: text or bare JSON. The AI SDK hands every state over as typed parts, which this
 *  gateway's driver would put on the wire as they are. */
const bareState = (parts: DecideOptions["state"]) => {
  const [first] = parts
  if (parts.length === 1 && first?.type === "json" && typeof first.value === "object" && first.value !== null)
    return first.value
  return parts
    .map((part) => (part.type === "text" ? part.text : JSON.stringify(part.type === "json" ? part.value : part)))
    .join("\n")
}

/** A boolean described on one side only, which OpenRouter's driver refuses: the description goes with the question. */
const bothSides = (q: Question): Question => {
  if (q.type !== "boolean" || !q.criteria) return q
  const { true: yes, false: no } = q.criteria
  if ((yes === undefined) === (no === undefined)) return q
  const side = yes === undefined ? `Criteria for false:\n${no}` : `Criteria for true:\n${yes}`
  return { type: "boolean", instructions: `${q.instructions}\n\n${side}` }
}

const nativeModel = (c: DecisionConnection, s: Pick<Secret, "value">, fetch: Fetch): Experimental_DecisionModel => {
  const modelId = c.model.trim()
  const options = { apiKey: s.value, ...(c.headers && { headers: { ...c.headers } }), fetch }
  if (c.format !== "openrouter") return FACTORY[c.format](options).decisionModel(modelId)
  const model = createOpenRouter(options).evaluationModel(modelId)
  return {
    specificationVersion: "v4",
    provider: model.provider,
    modelId,
    supportedQuestionTypes: ["choice", "score", "boolean"],
    doDecide: ({ state, questions, ...rest }) =>
      model.doEvaluate({ ...rest, state: bareState(state), questions } as Parameters<typeof model.doEvaluate>[0]),
  }
}

/** Why the service refused to judge this text, when that is what the failure was (fault.ts `blocked`): its block code,
 *  or `refusal` when it answered with refusals. Google's decisions endpoint answers a block as HTTP 400
 *  `{error: {code: "safety"}}`, which the SDK's error parser (numeric `code`, a `status`) does not read, so the message
 *  is a bare "Bad Request" and the code is only in the response body down the cause chain, where this driver reads it. */
export const blocked = (e: ModelError): string | undefined => {
  for (const c of causes(e)) if (Experimental_DecisionRefusalError.isInstance(c)) return "refusal"
  const body = readFault(e).body
  if (body) {
    try {
      if (JSON.parse(body)?.error?.code === "safety") return "safety"
    } catch {}
  }
  return undefined
}

export type ScriptedAnswers = Readonly<
  Record<string, BooleanAnswer | ChoiceAnswer | Omit<ScoreAnswer, "normalized" | "scale">>
>

const inRange = (n: number, max: number) => Number.isFinite(n) && n >= 0 && n <= max

const measurement = (id: string, q: Question, answer: ScriptedAnswers[string] | undefined) => {
  if (q.type === "boolean" && answer?.type === "boolean" && inRange(answer.probability, 1)) return answer
  if (q.type === "choice" && answer?.type === "choice" && Object.hasOwn(q.criteria, answer.choice)) return answer
  if (q.type === "score" && answer?.type === "score") {
    const scale = q.criteria.length - 1
    if (scale > 0 && inRange(answer.score, scale)) return { ...answer, scale, normalized: answer.score / scale }
  }
  throw new Error(`Missing or invalid decision answer for ${id}`)
}

/** Answer keys and kinds follow the question map. The SDK validates its wire format. */
function answersOf<Q extends Questions>(qs: Q, answers: ScriptedAnswers): DecisionResult<Q>["answers"] {
  return Object.fromEntries(
    Object.entries(qs).map(([id, q]) => [id, measurement(id, q, answers[id])]),
  ) as DecisionResult<Q>["answers"]
}

const validCriteria = {
  boolean: Schema.is(
    Schema.UndefinedOr(
      Schema.Record(Schema.String, Schema.UndefinedOr(Schema.String)).check(
        Schema.isPropertyNames(Schema.Literals(["true", "false"])),
      ),
    ),
  ),
  choice: Schema.is(Schema.Record(Schema.String, Schema.NullOr(Schema.String)).check(Schema.isMinProperties(1))),
  score: Schema.is(Schema.Array(Schema.String).check(Schema.isMinLength(2))),
}

/** Protocol field names stay inside the adapter. Caller keys may contain any text, including "__proto__". */
function wireQuestions<Q extends Questions>(qs: Q, shape: (q: Question) => Question = (q) => q) {
  const entries = Object.entries(qs).map(([key, question], i) => {
    if (!validCriteria[question.type](question.criteria))
      throw new Error(`Invalid ${question.type} criteria for ${key}`)
    return { key, question, wire: "q" + i }
  })
  if (entries.length === 0) throw new Error("Decision requires at least one question")
  return {
    questions: Object.fromEntries(entries.map(({ wire, question }) => [wire, shape(question)])),
    decode: (raw: ScriptedAnswers) =>
      answersOf(qs, Object.fromEntries(entries.map(({ wire, key }) => [key, raw[wire]]))),
  }
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined
}

const METADATA_KEY: Record<DecisionFormat, string> = {
  openrouter: "openrouter",
  systemone: "typesafe",
  google: "google",
  openai: "openai",
}

const confidenceOf = (metadata: unknown, format: DecisionFormat, id: string): unknown => {
  const entry = field(metadata, METADATA_KEY[format])
  const direct = field(field(entry, "confidence"), id)
  if (typeof direct === "number") return direct
  return format === "openrouter" ? field(field(field(entry, "answers"), id), "confidence") : undefined
}

export const compileNativeDecision = (
  c: DecisionConnection,
  s: Pick<Secret, "value"> | undefined,
  o: CompileOptions = {},
): BoundDecision => {
  if (!s) throw new ConnectionError({ code: "provider-no-key", message: "decision model: no key" })
  if (!c.model.trim()) throw new ConnectionError({ code: "provider-no-model", message: "decision model: no model" })
  const headers = c.headers ? { ...c.headers } : undefined
  const fixed = [s.value, ...headerSecrets(headers)]
  const secrets = o.secrets ? () => [...fixed, ...o.secrets!()] : () => fixed
  const baseFetch = o.fetch ?? fetchFor({ proxy: c.proxy })
  const session = new Headers(headers).get(SESSION_HEADER) ?? o.session ?? crypto.randomUUID()
  const defaultFetch = providerFetch({ proxy: c.proxy, headers }, { ...o, session, secrets, fetch: baseFetch })
  const url = decisionUrl(c)
  return {
    modelId: c.model.trim(),
    decide: (state, questions, options) =>
      Effect.suspend(() => {
        const exchange = o.onExchange && observe(o.onExchange, c.model, s.value, headers, o.secrets, c.format)
        return Effect.tryPromise({
          try: async (abortSignal) => {
            const wire = wireQuestions(questions, c.format === "openrouter" ? bothSides : undefined)
            const fetch = exchange
              ? providerFetch(
                  { proxy: c.proxy, headers },
                  { ...o, session, secrets, fetch: exchange.wrap(baseFetch, { bodyRedacted: true }) },
                )
              : defaultFetch
            const sent = routeFetch(fetch, url)
            const model = nativeModel(c, s, c.format === "systemone" ? unwrapResult(sent) : sent)
            const r = await experimental_decide({ model, state, questions: wire.questions, abortSignal, ...options })
            exchange?.finish(JSON.stringify(r.answers, null, 2))
            const raw = Object.fromEntries(
              Object.entries(r.answers).map(([id, answer]) => {
                const value = confidenceOf(r.providerMetadata, c.format, id)
                return [id, typeof value === "number" ? { ...answer, confidence: value } : answer]
              }),
            )
            const cache = field(r.providerMetadata?.openai?.usage, "input_tokens_details")
            const read = field(cache, "cached_tokens")
            const write = field(cache, "cache_write_tokens")
            return {
              answers: wire.decode(raw),
              usage: {
                input: r.usage.inputTokens ?? 0,
                output: r.usage.outputTokens ?? 0,
                cacheRead: typeof read === "number" ? read : 0,
                cacheWrite: typeof write === "number" ? write : 0,
              },
            }
          },
          catch: (cause) => observedError(cause, exchange),
        })
      }),
  }
}

/** A local model answers the caller's original question map. */
export const fakeDecision = (
  answer: (call: { state: DecisionState; questions: Questions }) => ScriptedAnswers,
): BoundDecision => ({
  modelId: "scripted-decision",
  decide: (state, questions) =>
    Effect.try({
      try: () => {
        wireQuestions(questions)
        return {
          answers: answersOf(questions, answer({ state, questions })),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }
      },
      catch: modelError,
    }),
})

/** The minimal connection test is independent of the install's enabled switch. */
export const probeDecision = (model: BoundDecision) =>
  model.decide("Hello.", { greeting: { type: "boolean", instructions: "Is this text a greeting?" } }, { maxRetries: 0 })
