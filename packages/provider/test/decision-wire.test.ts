// An LLM-mode decision through the real SDK adapters against aimock's native HTTP protocols: the rubric's schema as
// each wire format carries it, and the reply decoded back to the caller's own keys. The native decision endpoints have
// no aimock route; decision.test.ts covers them with a recorded fetch.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { LLMock } from "@copilotkit/aimock"
import { Effect } from "effect"
import { bind, type Trace } from "../src/connection.ts"
import { compileLlmDecision } from "../src/decide.ts"
import type { Format } from "../src/url.ts"

const questions = {
  "守则：是否替玩家说话？": { type: "boolean", instructions: "Does the draft speak for the player?" },
  next: { type: "choice", instructions: "Which action?", criteria: { attack: "strikes", end: "nothing more" } },
  mood: { type: "score", instructions: "How tense?", criteria: ["calm", "uneasy", "tense"] },
} as const
const wire = { q0: 0.1, q1: "end", q2: 1.5 } // wireQuestions renames the keys in order

test("an LLM-mode decision round-trips in every wire format", async () => {
  const mock = new LLMock({ port: 0 })
  await mock.start()
  try {
    for (const format of ["anthropic", "gemini", "openai-compatible"] as Format[]) {
      mock.reset()
      const traces: Trace[] = []
      const model = bind(
        {
          id: "test",
          format,
          endpoint: { url: mock.url, resolution: "format-default" },
          credential: { type: "api_key", key: "test-key" },
          model: format === "anthropic" ? "claude-haiku-5-5" : format === "gemini" ? "gemini-2.5-flash" : "gpt-5",
        },
        { onTrace: (t) => traces.push(t), traceBody: true },
      )
      mock.on({ hasToolResult: false }, { content: JSON.stringify(wire) })
      const result = await Effect.runPromise(
        compileLlmDecision(model).decide({ scene: "moved home" }, questions, { maxRetries: 0 }),
      )
      assert.deepEqual(
        result.answers,
        {
          "守则：是否替玩家说话？": { type: "boolean", probability: 0.1 },
          next: { type: "choice", choice: "end" },
          mood: { type: "score", score: 1.5, scale: 2, normalized: 0.75 },
        },
        format,
      )
      assert.equal(traces.length, 1, format)
      assert.equal(traces[0].status, 200, format)
      const body = traces[0].body!
      // the caller's keys never leave; the state does, and the rubric rides as the format's own response schema
      assert.ok(!body.includes("守则"), format)
      assert.match(body, /moved home/, format)
      const sent = JSON.parse(body)
      const schema =
        format === "anthropic"
          ? sent.output_config.format.schema
          : format === "gemini"
            ? sent.generationConfig.responseJsonSchema
            : sent.response_format.json_schema.schema
      assert.deepEqual([...schema.required].sort(), ["q0", "q1", "q2"], format)
      assert.deepEqual(schema.properties.q1.enum, ["attack", "end"], format)
    }
  } finally {
    await mock.stop()
  }
})
