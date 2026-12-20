import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { segmentTurnParts, turnParts } from "../src/chat-segments.ts"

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

test("a turn's answer is its closing prose; prose said on the way is an aside of the work", () => {
  const reason = { type: "reasoning", text: "Check the schema." } as const
  const tool = {
    type: "tool-call",
    call: { name: "docs_read", input: {}, toolCallId: "read", status: "completed" },
  } as const
  const said = (text: string) => ({ type: "text", text }) as const
  assert.deepEqual(turnParts([{ parts: [said("Let me look."), reason, tool] }, { parts: [said("Found it.")] }]), {
    work: [{ type: "aside", text: "Let me look." }, reason, tool],
    calls: [tool.call],
    answer: "Found it.",
  })
  // a turn that stops on a call has no answer yet: what it said so far stays with the work
  assert.deepEqual(turnParts([{ parts: [said("Let me look."), tool] }]), {
    work: [{ type: "aside", text: "Let me look." }, tool],
    calls: [tool.call],
    answer: undefined,
  })
  assert.deepEqual(turnParts([{ parts: [said("Hello.")] }]), { work: [], calls: [], answer: "Hello." })
})
