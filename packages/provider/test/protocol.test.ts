// The protocol check (#352): each conflict a request's hat, tools and sampling can have on a connection, none for the
// rest, and the refusal that names them all.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { checkProtocolCompatibility, ProtocolConflict, type ProtocolModel } from "../src/protocol.ts"

const claude: ProtocolModel = { format: "anthropic", prefill: false }
const compat: ProtocolModel = { format: "openai-compatible", prefill: true }
const codes = (...args: Parameters<typeof checkProtocolCompatibility>) =>
  checkProtocolCompatibility(...args).map((c) => c.code)

test("a bare run, a plain hat and tools on a tool-calling connection go together", () => {
  assert.deepEqual(codes(claude, undefined, []), [])
  assert.deepEqual(codes(claude, undefined, ["docs_search"]), [])
  assert.deepEqual(codes(compat, { deliver: "text", prefill: true }, []), [])
  assert.deepEqual(codes(claude, { deliver: "tool", handshake: true }, []), [])
})

test("a hat's prefill or tool delivery against tools that run in steps", () => {
  assert.deepEqual(codes(compat, { prefill: true }, ["docs_search"]), ["hat-prefill-tools"])
  assert.deepEqual(codes(compat, { deliver: "tool" }, ["docs_search"]), ["hat-deliver-tools"])
  assert.deepEqual(codes(claude, { prefill: true }, []), ["prefill-unsupported"])
  // call.ts refuses a tool delivery that ends in a prefill: the reply goes in the tool, not after it
  assert.deepEqual(codes(compat, { deliver: "tool", prefill: true }, []), ["hat-deliver-prefill"])
})

test("what a connection says it lacks: native tools, for tools, a tool delivery or a handshake", () => {
  const bare = { ...compat, tools: false, prefill: false }
  assert.deepEqual(codes(bare, undefined, []), [])
  assert.deepEqual(codes(bare, { deliver: "tool", handshake: true, prefill: true }, ["search"]), [
    "tools-unsupported",
    "prefill-unsupported",
    "hat-prefill-tools",
    "hat-deliver-tools",
    "hat-deliver-unsupported",
    "hat-deliver-prefill",
    "hat-handshake-unsupported",
  ])
})

test("sampling the Anthropic driver would drop: under thinking, or top P beside a temperature", () => {
  const [conflict] = checkProtocolCompatibility(claude, undefined, [], {
    effort: "high",
    sampling: { temperature: 0.7, topP: 0.9 },
  })
  assert.equal(conflict?.code, "sampling-with-thinking")
  assert.deepEqual(conflict?.knobs, ["temperature", "topP"])
  // the connection's own effort counts when the call names none
  assert.deepEqual(codes({ ...claude, effort: "low" }, undefined, [], { sampling: { topP: 0.9 } }), [
    "sampling-with-thinking",
  ])
  // thinking off, or no effort set at all: the knob goes out
  assert.deepEqual(codes(claude, undefined, [], { effort: "off", sampling: { temperature: 0.7 } }), [])
  assert.deepEqual(codes(claude, undefined, [], { sampling: { temperature: 0.7 } }), [])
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

test("the refusal names every conflict in plain words", () => {
  const conflicts = checkProtocolCompatibility({ ...compat, prefill: false }, { prefill: true }, ["a", "b"])
  const e = new ProtocolConflict({ conflicts })
  assert.deepEqual([e._tag, e.code, conflicts.length], ["tavern/ProtocolConflict", "protocol-conflict", 2])
  assert.match(e.message, /does not take a prefill; .*the tools a, b/)
})
