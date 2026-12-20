// What a request asks of its connection's protocol, refused before it leaves (#352): only conflicts known to be real.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { checkProtocolCompatibility, ProtocolConflict, type ProtocolModel } from "../src/protocol.ts"

const compat: ProtocolModel = { format: "openai-compatible", prefill: true }
const claude: ProtocolModel = { format: "anthropic", prefill: false, effort: "high" }
const codes = (...a: Parameters<typeof checkProtocolCompatibility>) =>
  checkProtocolCompatibility(...a).map((c) => c.code)

test("a hat delivering through its tool, or continuing a prefill, cannot share a turn with tools that run in steps", () => {
  assert.deepEqual(codes(compat, { deliver: "tool" }, ["search"]), ["hat-deliver-tools"])
  assert.deepEqual(codes(compat, { prefill: true }, ["search"]), ["hat-prefill-tools"])
  assert.deepEqual(codes(compat, { deliver: "tool", prefill: true }, []), [])
})

test("what a connection says it lacks is refused: native tools, a prefill", () => {
  const bare = { ...compat, tools: false, prefill: false }
  assert.deepEqual(codes(bare, { deliver: "tool", handshake: true, prefill: true }, ["search"]), [
    "tools-unsupported",
    "hat-deliver-tools",
    "hat-prefill-tools",
    "hat-deliver-unsupported",
    "hat-handshake-unsupported",
    "prefill-unsupported",
  ])
})

test("Anthropic under thinking takes temperature only at 1 and top P only from 0.95; with thinking off, any", () => {
  assert.deepEqual(codes(claude, undefined, [], { sampling: { temperature: 0.5 } }), ["sampling-with-thinking"])
  assert.deepEqual(codes(claude, undefined, [], { sampling: { topP: 0.9 } }), ["sampling-with-thinking"])
  assert.deepEqual(codes(claude, undefined, [], { sampling: { temperature: 1, topP: 0.95 } }), [])
  assert.deepEqual(codes(claude, undefined, [], { effort: "off", sampling: { temperature: 0.2 } }), [])
  assert.deepEqual(codes({ ...claude, effort: undefined }, undefined, [], { sampling: { temperature: 0.2 } }), [])
  assert.deepEqual(codes({ ...compat, effort: "high" }, undefined, [], { sampling: { temperature: 0.2 } }), [])
})

test("the refusal names every conflict in plain words", () => {
  const conflicts = checkProtocolCompatibility({ ...compat, prefill: false }, { prefill: true }, ["a", "b"])
  const e = new ProtocolConflict({ conflicts })
  assert.deepEqual([e._tag, e.code, conflicts.length], ["tavern/ProtocolConflict", "protocol-conflict", 2])
  assert.match(e.message, /the tools a, b .*; the hat ends in an assistant message/)
})
