import assert from "node:assert/strict"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import { decisionOf, type DecisionSpec } from "../src/model.ts"
import { fakeDecision } from "@effect-tavern/provider/src/decide.ts"
import { DECISION_FORMATS } from "@effect-tavern/provider/src/decision.ts"

test("decisionOf keeps an already-bound dedicated decision model", () => {
  const bound = fakeDecision(() => ({ check: { type: "boolean", probability: 0.9 } }))
  assert.equal(decisionOf(bound), bound)
})

test("decisionOf compiles a dedicated service description", async () => {
  const sent: { url?: string; headers?: Headers; body?: string } = {}
  const spec: DecisionSpec = {
    format: "google",
    model: "dedicated-decision",
    key: "decision-secret",
    url: "https://decision.example/v1",
    fetch: async (input, init) => {
      sent.url = input instanceof Request ? input.url : String(input)
      sent.headers = new Headers(init?.headers)
      sent.body = typeof init?.body === "string" ? init.body : ""
      return Response.json({ answers: { q0: { type: "noul", noul: 0.91, confidence: 0.91 } } })
    },
  }
  const result = await Effect.runPromise(
    decisionOf(spec).decide("scene", { check: { type: "boolean", instructions: "Relevant?" } }),
  )

  assert.equal(sent.url, "https://decision.example/v1/decisions")
  assert.equal(sent.headers?.get("x-goog-api-key"), "decision-secret")
  assert.match(sent.body ?? "", /dedicated-decision/)
  assert.equal(result.answers.check?.type, "boolean")
  if (result.answers.check?.type === "boolean") assert.equal(result.answers.check.probability, 0.91)
})

test("decisionOf defaults an omitted model to its format's configured model", async () => {
  let body = ""
  const decision: DecisionSpec = {
    format: "google",
    key: "decision-secret",
    fetch: async (_input, init) => {
      body = typeof init?.body === "string" ? init.body : ""
      return Response.json({ answers: { q0: { type: "noul", noul: 0.9, confidence: 0.9 } } })
    },
  }
  await Effect.runPromise(
    decisionOf(decision).decide("scene", { check: { type: "boolean", instructions: "Relevant?" } }),
  )
  assert.match(body, new RegExp(DECISION_FORMATS.google.model))
})
