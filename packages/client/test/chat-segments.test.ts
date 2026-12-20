import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { segmentTurnParts } from "../src/chat-segments.ts"

test("only visible prose separates work across model requests", () => {
  const reason = { type: "reasoning", text: "Check the schema." } as const
  const tool = {
    type: "tool-call",
    call: { name: "docs_read", input: {}, toolCallId: "read", status: "completed" },
  } as const
  const draft = {
    type: "tool-call",
    call: { name: "cards_draft", input: {}, toolCallId: "save", status: "completed", draftId: "d" },
  } as const
  const prose = { type: "text", text: "I found the setting." } as const
  const input = [
    { parts: [{ type: "reasoning", text: "", providerOptions: { anthropic: { signature: "kept" } } }, reason, tool] },
    { parts: [{ type: "text", text: "\n" }, reason, prose, draft] },
  ] as const
  assert.deepEqual(segmentTurnParts(input), [
    { type: "chain", parts: [reason, tool, reason], calls: [tool.call] },
    prose,
    { type: "chain", parts: [draft], calls: [draft.call] },
  ])
})
