// What each decision protocol puts on the wire beyond the plain call (decision.test.ts): the address any saved base
// leads to, the state and the one-sided boolean OpenRouter's driver would send otherwise or refuse, and Cloudflare's
// envelope around a System One answer.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import { test } from "vite-plus/test"
import { compileNativeDecision, probeDecision, type DecisionState } from "../src/decide.ts"
import { DECISION_FORMATS, DecisionFormat, decisionUrl, type DecisionConnection } from "../src/decision.ts"
import { readFault } from "../src/fault.ts"
import { ModelId } from "../src/ids.ts"

const wired = (c: DecisionConnection, res: () => Response) => {
  const sent: { url: string; body: unknown }[] = []
  const model = compileNativeDecision(
    c,
    { value: "key-0123456789abcdef" },
    {
      fetch: async (input, init) => {
        sent.push({
          url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          body: JSON.parse(init?.body as string),
        })
        return res()
      },
    },
  )
  return { model, sent }
}

test("OpenRouter gets the state bare, as System One documents it, and takes a boolean described on one side", async () => {
  const oneSided = {
    alone: { type: "boolean", instructions: "Is the player alone?", criteria: { true: "Nobody else is present." } },
  } as const
  const json = { type: "json", value: { turn: 3 } } as const
  const states: [DecisionState, unknown][] = [
    ["<scene>\n河灯\n</scene>", "<scene>\n河灯\n</scene>"],
    [{ turn: 3 }, { turn: 3 }],
    [[json], { turn: 3 }],
    [[{ type: "text", text: "河灯" }, json], '河灯\n{"turn":3}'],
  ]
  for (const [state, wire] of states) {
    const model = DECISION_FORMATS.openrouter.model
    const w = wired({ format: "openrouter", model }, () =>
      Response.json({ answers: { q0: { type: "noul", noul: 0.5 } } }),
    )
    const r = await Effect.runPromise(w.model.decide(state, oneSided))
    assert.equal(r.answers.alone.probability, 0.5)
    assert.deepEqual(w.sent[0]?.body, {
      model,
      state: wire,
      questions: {
        q0: { type: "noul", instructions: "Is the player alone?\n\nCriteria for true:\nNobody else is present." },
      },
    })
  }
})

test("Clef at Cloudflare's own address answers inside the API's envelope; a refusal stays one", async () => {
  const clef: DecisionConnection = {
    format: "systemone",
    model: ModelId.make("clef"),
    url: "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run/@cf/cloudflare/clef",
    exact: true,
  }
  const answer = {
    model: "clef",
    answers: {
      q0: { type: "choice", choice: "attack", probabilities: { attack: 0.9, end: 0.1 }, confidence: 0.95 },
    },
    usage: { input_tokens: 18, output_tokens: 0 },
  }
  const enveloped = wired(clef, () => Response.json({ result: answer, success: true, errors: [], messages: [] }))
  const r = await Effect.runPromise(
    enveloped.model.decide("林默拔剑。", {
      act: { type: "choice", instructions: "Which action?", criteria: { attack: "strikes", end: null } },
    }),
  )
  assert.deepEqual(r.answers.act, {
    type: "choice",
    choice: "attack",
    probabilities: { attack: 0.9, end: 0.1 },
    confidence: 0.95,
  })
  assert.equal(r.usage.input, 18)

  const denied = wired(clef, () =>
    Response.json({ result: null, success: false, errors: [{ message: "Authentication error" }] }, { status: 401 }),
  )
  assert.equal(readFault(await Effect.runPromise(Effect.flip(probeDecision(denied.model)))).status, 401)
})

const word = Arbitrary.schema(Schema.Literals(["v1", "openai", "@cf", "a-b_c", "client", "8"]))
const around = Arbitrary.schema(Schema.Literals(["", " ", "\t", "\u3000"]))
const format = Arbitrary.schema(DecisionFormat)
const exact = Arbitrary.schema(Schema.Boolean)

it.effect.prop(
  "a request goes to the address decisionUrl shows: verbatim when exact, else the protocol's path on the base",
  {
    origin: Arbitrary.schema(Schema.Literals(["https://relay.example", "http://127.0.0.1:8080", "http://[::1]:7"])),
    prefix: Arbitrary.array(word, { maxLength: 4 }),
    slashes: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
    query: Arbitrary.array(word, { maxLength: 2 }),
    around,
    format,
    exact,
  },
  (o) =>
    Effect.gen(function* () {
      const base = o.origin + o.prefix.map((p) => `/${p}`).join("")
      const query = o.query.length ? `?${o.query.map((q) => `${q}=1`).join("&")}` : ""
      const saved = base + "/".repeat(o.slashes) + query
      const c: DecisionConnection = {
        format: o.format,
        model: DECISION_FORMATS[o.format].model,
        url: o.around + saved + o.around,
        exact: o.exact,
      }
      assert.equal(decisionUrl(c), o.exact ? saved : base + DECISION_FORMATS[o.format].path + query)
      const w = wired(c, () => Response.json({}, { status: 400 }))
      yield* Effect.flip(probeDecision(w.model))
      assert.deepEqual(
        w.sent.map((s) => s.url),
        [decisionUrl(c)],
      )
    }),
)

it.prop("a blank address is the protocol's own, exact or not", { around, format, exact }, (o) =>
  assert.equal(
    decisionUrl({ format: o.format, url: o.around, exact: o.exact }),
    DECISION_FORMATS[o.format].url + DECISION_FORMATS[o.format].path,
  ),
)
