import { test } from "vite-plus/test"
import { ModelId, SecretId } from "../src/ids.ts"
// A decision model from its own connection, on the wire and through `decide`: each format's request goes to its own
// address (or exact endpoint URL verbatim when `exact: true`) with the vault key and custom headers, answers come back
// typed by question with confidence extracted, and a safety block is told from any other failure by its code.
import assert from "node:assert/strict"
import { Effect } from "effect"
import { ModelError } from "../src/fault.ts"
import { blocked, compileNativeDecision, fakeDecision, probeDecision } from "../src/decide.ts"
import { DECISION_FORMATS, decisionUrl, type DecisionConnection, type DecisionFormat } from "../src/decision.ts"
import type { Secret } from "../src/providers.ts"
import type { Questions } from "../src/decide.ts"

const key: Secret = { id: SecretId.make("s"), name: "K", type: "api_key", value: "key-0123456789abcdef" }
const config = (format: DecisionFormat, more: Partial<DecisionConnection> = {}): DecisionConnection => ({
  format,
  model: DECISION_FORMATS[format].model,
  ...more,
})
const guard = "章节/守则：是否替玩家说话？ includes spaces and punctuation / deliberately over sixty-four characters"
const questions = {
  [guard]: {
    type: "boolean",
    instructions: "Does the draft speak for the player?",
    criteria: { true: "It writes the player's words.", false: "Only the world acts." },
  },
  q0: { type: "choice", instructions: "Which action?", criteria: { attack: "strikes", end: "nothing more" } },
} as const

interface Sent {
  url: string
  headers: Headers
  body: { model?: string; questions?: Record<string, { type: string; criteria?: Record<string, string> }> }
}
/** A model whose one fetch is recorded and answered with `res`. */
const wired = (c: DecisionConnection, res: () => Response, more: Parameters<typeof compileNativeDecision>[2] = {}) => {
  const sent: Sent[] = []
  const model = compileNativeDecision(c, key, {
    ...more,
    fetch: async (input, init) => {
      sent.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        headers: new Headers(init?.headers),
        body: JSON.parse(init?.body as string) as Sent["body"],
      })
      return res()
    },
  })
  return { model, sent }
}
const failure = (e: Effect.Effect<unknown, ModelError>) => Effect.runPromise(Effect.flip(e))

// google: the default address, the key header, noul with its descriptions, typed answers, input-only usage
const g = wired(config("google"), () =>
  Response.json({
    answers: {
      q1: { type: "choice", choice: "end", probabilities: { attack: 0.2, end: 0.8 }, confidence: 0.8 },
      q0: { type: "noul", noul: 0.94, confidence: 0.94 },
    },
    usage: { total_input_tokens: 42, total_output_tokens: 0, total_tokens: 42 },
  }),
)

test("a decision request carries its key, agent, model and questions", async () => {
  const r = await Effect.runPromise(g.model.decide("林默接过怀表。", questions))

  assert.equal(g.sent[0]?.url, "https://generativelanguage.googleapis.com/v1beta/decisions")
  assert.equal(g.sent[0]?.headers.get("x-goog-api-key"), key.value)
  assert.equal(g.sent[0]?.headers.get("user-agent"), "effect-tavern")
  assert.equal(g.sent[0]?.body.model, "gemini-decision-1")
  assert.deepEqual(Object.keys(g.sent[0].body.questions!), ["q0", "q1"])
  assert.equal(g.sent[0]?.body.questions?.q0?.type, "noul")
  assert.equal(g.sent[0]?.body.questions?.q0?.criteria?.["true_description"], "It writes the player's words.")
  assert.deepEqual(Object.keys(r.answers).sort(), Object.keys(questions).sort())
  assert.equal(r.answers[guard].probability, 0.94)
  assert.equal(r.answers[guard].confidence, 0.94)
  assert.equal(r.answers.q0.confidence, 0.8)
  assert.equal(r.answers.q0.choice, "end")
  assert.equal(r.answers.q0.probabilities?.end, 0.8)
  assert.deepEqual(r.usage, { input: 42, output: 0, cacheRead: 0, cacheWrite: 0 })
})

test("openrouter decisions hits /api/v1/decisions, carries bearer + custom headers, and reads answer confidence", async () => {
  const or = wired(config("openrouter", { headers: { "x-title": "Effect Tavern" } }), () =>
    Response.json({
      id: "dec-1",
      model: "cloudflare/clef-flash",
      answers: {
        q0: { type: "noul", noul: 0.87 },
        q1: { type: "choice", choice: "end", probabilities: { attack: 0.15, end: 0.85 }, confidence: 0.91 },
      },
      usage: { input_tokens: 55, output_tokens: 4 },
    }),
  )
  const r = await Effect.runPromise(or.model.decide("林默接过怀表。", questions))

  assert.equal(or.sent[0]?.url, "https://openrouter.ai/api/v1/decisions")
  assert.equal(decisionUrl(config("openrouter")), "https://openrouter.ai/api/v1/decisions")
  assert.equal(or.sent[0]?.headers.get("authorization"), `Bearer ${key.value}`)
  assert.equal(or.sent[0]?.headers.get("x-title"), "Effect Tavern")
  assert.equal(or.sent[0]?.headers.get("user-agent"), "effect-tavern")
  assert.equal(or.sent[0]?.body.model, "cloudflare/clef-flash")
  assert.equal(r.answers[guard].probability, 0.87)
  assert.equal(r.answers.q0.choice, "end")
  assert.equal(r.answers.q0.confidence, 0.91)
  assert.deepEqual(r.usage, { input: 55, output: 4, cacheRead: 0, cacheWrite: 0 })
})

test("systemone reads typesafe provider metadata confidence", async () => {
  const s1 = wired(config("systemone"), () =>
    Response.json({
      answers: {
        q0: { type: "noul", noul: 0.72 },
        q1: { type: "choice", choice: "attack", probabilities: { attack: 0.9, end: 0.1 }, confidence: 0.95 },
      },
      usage: { input_tokens: 18, output_tokens: 0 },
    }),
  )
  const r = await Effect.runPromise(s1.model.decide("林默拔剑。", questions))

  assert.equal(s1.sent[0]?.url, "https://api.typesafe.ai/v1/systemone")
  assert.equal(s1.sent[0]?.headers.get("authorization"), `Bearer ${key.value}`)
  assert.equal(r.answers[guard].probability, 0.72)
  assert.equal(r.answers.q0.choice, "attack")
  assert.equal(r.answers.q0.confidence, 0.95)
  assert.deepEqual(r.usage, { input: 18, output: 0, cacheRead: 0, cacheWrite: 0 })
})

test("exact URL routes verbatim without appending protocol path and preserves trace, headers and redaction", async () => {
  const exactEndpoint = "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run/@cf/cloudflare/clef"
  for (const format of ["systemone", "openrouter", "google", "openai"] as const) {
    const traces: string[] = []
    const exchanges: string[] = []
    const c = config(format, {
      url: exactEndpoint,
      exact: true,
      headers: { "x-custom": "token-secret-xyz987654321" },
    })
    assert.equal(decisionUrl(c), exactEndpoint)
    const w = wired(c, () => Response.json({ error: { message: "bad" } }, { status: 400 }), {
      onTrace: (t) => traces.push(t.url),
      onExchange: (ex) => {
        if (ex.kind === "request") exchanges.push(ex.url)
      },
    })
    await failure(probeDecision(w.model))
    assert.equal(w.sent[0]?.url, exactEndpoint)
    assert.equal(w.sent[0]?.headers.get("x-custom"), "token-secret-xyz987654321")
    assert.deepEqual(traces, [exactEndpoint])
    assert.deepEqual(exchanges, [exactEndpoint])
  }
})

test("a block: HTTP 400 with a string code the SDK's parser does not read; `blocked` finds it in the body", async () => {
  const safety = wired(config("google"), () =>
    Response.json({ error: { code: "safety", message: "Request blocked due to safety violations." } }, { status: 400 }),
  )
  assert.equal(blocked(await failure(safety.model.decide("…", questions))), "safety")
  const quota = wired(config("google"), () =>
    Response.json({ error: { code: 400, message: "API key not valid.", status: "INVALID_ARGUMENT" } }, { status: 400 }),
  )
  const refused = await failure(probeDecision(quota.model))
  assert.equal(blocked(refused), undefined)
  assert.match(refused.message, /API key not valid/)
})

test("all formats and custom base addresses route to the expected endpoint with their auth header", async () => {
  for (const [c, url] of [
    [config("openrouter"), "https://openrouter.ai/api/v1/decisions"],
    [
      config("openrouter", { url: "https://relay.example/custom-prefix/" }),
      "https://relay.example/custom-prefix/decisions",
    ],
    [config("openai"), "https://api.openai.com/v1/decisions"],
    [config("systemone"), "https://api.typesafe.ai/v1/systemone"],
    [config("google", { url: "https://relay.example/v1beta/" }), "https://relay.example/v1beta/decisions"],
  ] as const) {
    const w = wired(c, () => Response.json({ error: { message: "no" } }, { status: 400 }))
    await failure(probeDecision(w.model))
    assert.equal(w.sent[0]?.url, url)
    assert.equal(decisionUrl(c), url)
    if (c.format !== "google") assert.equal(w.sent[0]?.headers.get("authorization"), `Bearer ${key.value}`)
  }
  assert.throws(() => compileNativeDecision(config("google"), undefined), /no key/)
  assert.throws(() => compileNativeDecision(config("google", { model: ModelId.make(" ") }), key), /no model/)
})

test("invalid decision rubrics fail through ModelError before any adapter sends a request", async () => {
  const native = wired(config("google"), () => Response.json({}))
  let sent = 0
  const scripted = fakeDecision(() => {
    sent++
    return {}
  })
  const invalid: Questions[] = [
    {},
    { action: { type: "choice", instructions: "Choose", criteria: {} } },
    { odds: { type: "score", instructions: "Assess", criteria: JSON.parse('["one level"]') } },
    { guard: { type: "boolean", instructions: "Assess", criteria: JSON.parse('{"maybe":"unknown"}') } },
  ]
  for (const model of [native.model, scripted])
    for (const qs of invalid) {
      const err = await failure(model.decide("river", qs, { maxRetries: 0 }))
      assert.ok(err instanceof ModelError)
      assert.match(err.message, /at least one question|Invalid .* criteria/)
    }
  assert.equal(native.sent.length, 0)
  assert.equal(sent, 0)
})

test("native score uses its ordered scale and keeps the provider's reported confidence and cache usage", async () => {
  const w = wired(config("openai"), () =>
    Response.json({
      answers: [
        {
          type: "score",
          name: "q0",
          score: 1.5,
          confidence: 0.8,
          probabilities: [
            { value: 0, probability: 0 },
            { value: 1, probability: 0.5 },
            { value: 2, probability: 0.5 },
          ],
        },
      ],
      usage: { input_tokens: 30, output_tokens: 2, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 4 } },
    }),
  )
  const result = await Effect.runPromise(
    w.model.decide(
      { scene: "river" },
      {
        odds: { type: "score", instructions: "Assess difficulty", criteria: ["bad", "fair", "good"] },
      },
    ),
  )
  assert.deepEqual(result.answers.odds, {
    type: "score",
    score: 1.5,
    scale: 2,
    normalized: 0.75,
    confidence: 0.8,
    probabilities: { "0": 0, "1": 0.5, "2": 0.5 },
  })
  assert.deepEqual(result.usage, { input: 30, output: 2, cacheRead: 8, cacheWrite: 4 })
})

test("a typed refusal from the decision endpoint hands the request back to its caller", async () => {
  const w = wired(config("openai"), () => Response.json({ answers: [{ type: "refusal", name: "q0" }] }))
  assert.equal(blocked(await failure(probeDecision(w.model))), "refusal")
})

test("a scripted rubric cannot give an action a chance beyond its scale", async () => {
  const decision = fakeDecision(() => ({ odds: { type: "score", score: 5 } }))
  const err = await failure(
    decision.decide("river", {
      odds: { type: "score", instructions: "How difficult is the crossing?", criteria: ["low", "mid", "high"] },
    }),
  )
  assert.match(err.message, /invalid decision answer for odds/)
})

test("a scripted connection receives and returns the caller's own keys", async () => {
  const state = { turn: 3 }
  const model = fakeDecision((call) => {
    assert.deepEqual(call, { state, questions })
    return { [guard]: { type: "boolean", probability: 0.4 }, q0: { type: "choice", choice: "attack" } }
  })
  const { answers } = await Effect.runPromise(model.decide(state, questions))
  assert.equal(answers[guard].probability, 0.4)
  assert.equal(answers.q0.choice, "attack")
})
