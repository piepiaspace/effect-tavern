// The protocol check: each conflict a request's hat, tools and sampling can have on a connection, and none for the rest.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { checkProtocolCompatibility, type ProtocolModel } from "../src/protocol.ts"

const claude: ProtocolModel = { format: "anthropic", prefill: false }
const compat: ProtocolModel = { format: "openai-compatible", prefill: true }
const codes = (...args: Parameters<typeof checkProtocolCompatibility>) =>
  checkProtocolCompatibility(...args).map((c) => c.code)

test("a bare run, a plain hat and tools on a tool-calling connection go together", () => {
  assert.deepEqual(codes(claude, undefined, []), [])
  assert.deepEqual(codes(claude, undefined, ["docs_search"]), [])
  assert.deepEqual(codes(compat, { deliver: "text", prefill: true }, []), [])
  assert.deepEqual(codes(claude, { deliver: "tool" }, []), [])
})

test("a hat's prefill or tool delivery against a native multi-step tool run", () => {
  assert.deepEqual(codes(compat, { prefill: true }, ["docs_search"]), ["hat-prefill-with-tools"])
  assert.deepEqual(codes(compat, { deliver: "tool" }, ["docs_search"]), ["hat-deliver-tool-with-tools"])
  assert.deepEqual(codes(claude, { prefill: true }, []), ["hat-prefill-unsupported"])
  assert.deepEqual(codes(compat, { deliver: "tool", prefill: true }, []), ["hat-deliver-tool-with-prefill"])
})

test("tools, or a tool delivery, on a connection without native tool calling", () => {
  const plain = { ...compat, tools: false }
  assert.deepEqual(codes(plain, undefined, ["docs_search"]), ["tools-unsupported"])
  assert.deepEqual(codes(plain, { deliver: "tool" }, []), ["hat-deliver-tool-unsupported"])
  assert.deepEqual(codes(plain, undefined, []), [])
})

test("sampling against thinking where the driver drops it: Claude with effort on", () => {
  const [conflict] = checkProtocolCompatibility(claude, undefined, [], {
    effort: "high",
    sampling: { temperature: 0.7, topP: 0.9 },
  })
  assert.equal(conflict?.code, "sampling-with-thinking")
  if (conflict?.code === "sampling-with-thinking") assert.deepEqual(conflict.knobs, ["temperature", "topP"])
  // the connection's own effort counts when the call names none
  assert.deepEqual(codes({ ...claude, effort: "low" }, undefined, [], { sampling: { topP: 0.9 } }), [
    "sampling-with-thinking",
  ])
  // thinking off, or no effort set at all: the knob goes out
  assert.deepEqual(codes(claude, undefined, [], { effort: "off", sampling: { temperature: 0.7 } }), [])
  assert.deepEqual(codes(claude, undefined, [], { sampling: { temperature: 0.7 } }), [])
  // both knobs without thinking: Claude keeps the temperature and drops topP
  assert.deepEqual(codes(claude, undefined, [], { sampling: { temperature: 0.7, topP: 0.9 } }), [
    "temperature-with-top-p",
  ])
  // no claim about a wire whose model the harness cannot know
  assert.deepEqual(codes(compat, undefined, [], { effort: "high", sampling: { temperature: 0.7, topP: 0.9 } }), [])
  assert.deepEqual(
    codes({ format: "gemini", prefill: false }, undefined, [], { effort: "high", sampling: { temperature: 1 } }),
    [],
  )
})
