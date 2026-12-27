// Real SDK adapters against aimock's native HTTP protocols, driven directly by AgentCore.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { LLMock } from "@copilotkit/aimock"
import { Effect, Schema } from "effect"
import { bind, type Trace } from "@effect-tavern/provider/src/connection.ts"
import { loopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { providerStep, runAgent, type AgentEvent } from "@effect-tavern/runtime/src/agent-core/index.ts"
import { agentTools } from "@effect-tavern/runtime/src/pipeline/agent-call.ts"

test("AgentCore staged tools round-trip in every wire format", async () => {
  const mock = new LLMock({ port: 0 })
  await mock.start()

  try {
    for (const format of ["anthropic", "gemini", "openai-compatible"] as Format[]) {
      mock.reset()
      const traces: Trace[] = []
      mock.on(
        { hasToolResult: false },
        {
          ...(format === "gemini" ? { finishReason: "stop" } : {}),
          toolCalls: [{ id: "read1", name: "read", arguments: { key: "missing" } }],
        },
      )
      mock.on(
        { toolResultContains: "not_found" },
        {
          ...(format === "gemini" ? { finishReason: "stop" } : {}),
          toolCalls: [
            { id: "read2", name: "read", arguments: { key: "entry", detail: "full" } },
            { id: "finish1", name: "finish", arguments: { summary: "found" } },
          ],
        },
      )
      const model = bind(
        {
          id: "test",
          format,
          endpoint: { url: mock.url, resolution: "format-default" },
          credential: { type: "api_key", key: "test-key" },
          model: format === "anthropic" ? "claude-haiku-5-5" : format === "gemini" ? "gemini-2.5-flash" : "gpt-5",
        },
        {
          onTrace: (t) => traces.push(t),
          traceBody: true,
        },
      )
      const reads: string[] = []
      const events: AgentEvent[] = []
      const out = await Effect.runPromise(
        runAgent({
          snapshot: {
            task: "test-stage",
            model,
            messages: [
              { role: "system", content: "Use read, then finish. Tools return structured errors for invalid keys." },
              { role: "user", content: "Find entry." },
            ],
            tools: agentTools({
              read: loopTool(
                Schema.Struct({ key: Schema.String, detail: Schema.optionalKey(Schema.Literals(["full", "brief"])) }),
                "Read an entry",
                async ({ key }) => {
                  reads.push(key)
                  return key === "entry"
                    ? { ok: true, value: { text: "frozen evidence" } }
                    : { ok: false, code: "not_found", message: "Use entry" }
                },
              ),
              finish: loopTool(Schema.Struct({ summary: Schema.String }), "Complete", async ({ summary }) => ({
                ok: true,
                value: summary,
              })),
            }),
            call: { effort: "off" },
            cacheKey: { toolChoice: "auto", maxOutputTokens: 256, effort: "off" },
            completion: { kind: "tool", tool: "finish", explorationSteps: 2 },
            budget: { maxSteps: 3, maxOutputTokens: 256 },
          },
          step: providerStep,
          onEvent: (event) => events.push(event),
        }),
      )
      assert.equal(out.status, "completed", format)
      if (out.status === "completed") assert.equal(out.value, "found")
      assert.deepEqual(reads, ["missing", "entry"])
      assert.equal(traces.length, 2)
      assert.ok(traces.every((t) => t.status === 200))
      const toolEnds = events.filter((e): e is Extract<AgentEvent, { kind: "tool-end" }> => e.kind === "tool-end")
      assert.equal(toolEnds[0]?.result.ok, false)
      assert.deepEqual(
        toolEnds.filter((e) => e.step === 1).map((c) => c.name),
        ["read", "finish"],
      )
      const [first, second] = traces.map((t) => JSON.parse(t.body!))
      if (format === "anthropic") {
        const readDef = first!.tools.find((t: any) => t.name === "read")
        assert.deepEqual(readDef.input_schema.required, ["key"])
        assert.equal(readDef.input_schema.properties.detail.type, "string")
        assert.ok(second!.messages.some((m: any) => m.content?.some?.((p: any) => p.type === "tool_use")))
        const result = second!.messages.flatMap((m: any) => m.content).find((p: any) => p.type === "tool_result")
        assert.equal(result.is_error, true)
        assert.equal(result.tool_use_id, "read1")
        assert.match(JSON.stringify(result.content), /not_found/)
      } else if (format === "gemini") {
        const defs = first!.tools.flatMap((t: any) => t.functionDeclarations ?? [])
        const readDef = defs.find((d: any) => d.name === "read")
        assert.deepEqual(readDef.parametersJsonSchema.required, ["key"])
        const parts = second!.contents.flatMap((m: any) => m.parts)
        assert.ok(parts.some((p: any) => p.functionCall?.name === "read"))
        const result = parts.find((p: any) => p.functionResponse)
        assert.equal(result.functionResponse.name, "read")
        assert.match(JSON.stringify(result.functionResponse.response), /not_found/)
      } else {
        const readDef = first!.tools.find((t: any) => t.function.name === "read")
        assert.deepEqual(readDef.function.parameters.required, ["key"])
        assert.ok(second!.messages.some((m: any) => m.role === "assistant" && m.tool_calls?.length))
        const result = second!.messages.find((m: any) => m.role === "tool")
        assert.equal(result.tool_call_id, "read1")
        assert.match(result.content, /not_found/)
      }
    }
  } finally {
    await mock.stop()
  }
})
