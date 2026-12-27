import { it } from "@effect/vitest"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { makeReadOutputTool } from "../src/agent-core/tool-policy.ts"
import { chatBodies } from "../src/attachment-cas.ts"
import { chatAgentTools } from "../src/chat-agent-tools.ts"
import type { AgentResolution } from "../src/agent-core/types.ts"

const tools = () =>
  chatAgentTools({
    enableAutoApply: () => {},
    foreign: [],
    lease: "lease",
    format: "openai-compatible",
    changes: { announce: () => Effect.void },
    catalog: undefined,
    ops: [],
    scope: () => "readonly",
    grant: undefined,
    bodies: chatBodies([], new Map(), () => new Map()),
  })

const context = (toolCallId: string, resolution?: AgentResolution) => ({
  step: 0,
  toolCallId,
  signal: new AbortController().signal,
  onUpdate: () => {},
  finalizeReserve: false,
  ...(resolution && { resolution }),
})

const evaluate = async <A>(value: Effect.Effect<A, unknown> | Promise<A>): Promise<A> =>
  Effect.isEffect(value) ? Effect.runPromise(value) : value

it("ask_user plans suspension and consumes a validated answer on resume", async () => {
  const surface = await Effect.runPromise(tools())
  const ask = surface.ask_user
  assert.ok(ask?.executeAgent)
  const input = {
    items: [{ id: "tone", question: "Which tone?", options: [{ id: "warm", label: "Warm" }] }],
  }
  const suspended = await evaluate(ask.executeAgent(input, context("ask-1")))
  assert.equal(suspended.kind, "suspend")
  if (suspended.kind !== "suspend") return
  assert.deepEqual(suspended.question, { kind: "choice", toolCallId: "ask-1", items: input.items })
  const completed = await evaluate(
    ask.executeAgent(
      input,
      context("ask-1", {
        toolCallId: "ask-1",
        approve: true,
        answer: { kind: "choice", answers: { tone: { selected: ["warm"] } } },
      }),
    ),
  )
  assert.deepEqual(completed, {
    kind: "result",
    result: { ok: true, value: { kind: "choice", answers: { tone: { selected: ["warm"] } } } },
  })
})

it("read_output is owned solely by AgentCore's ToolResultPolicy CAS surface", async () => {
  const surface = await Effect.runPromise(tools())
  assert.equal(surface.read_output, undefined)
  const read = makeReadOutputTool({
    put: () => Effect.succeed("0".repeat(64)),
    read: () => Effect.succeed(undefined),
  })
  assert.equal(typeof read.execute, "function")
  const output = await evaluate(read.execute({ hash: "000000000000000000000000" }, context("read-1")))
  assert.deepEqual(output, {
    ok: false,
    code: "not_found",
    message: "No output or attachment is kept under 000000000000000000000000.",
  })
})
