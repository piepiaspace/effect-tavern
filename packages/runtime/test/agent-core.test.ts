import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider"
import { compileCache, markLoopBreakpoints, uncompileCache, zoned } from "@effect-tavern/provider/src/cache.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { toolResultOutput } from "@effect-tavern/provider/src/tool-result.ts"
import type { Streamed } from "@effect-tavern/provider/src/tool-step.ts"
import { Effect, Fiber, Schema } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import {
  applyToolResultPolicy,
  makeAgentMailbox,
  runAgent,
  type AgentResolution,
  type AgentOutcome,
  type AgentRunnerOptions,
  type InvocationSnapshot,
} from "../src/agent-core/index.ts"
import { argsFingerprint } from "../src/agent-core/checkpoint.ts"
import { messageSourceOf, tagMessageSource } from "../src/agent-core/provenance.ts"

const reverseObjectMembers = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(reverseObjectMembers)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([key, member]) => [key, reverseObjectMembers(member)]),
        )
      : value

it.prop("tool argument fingerprints ignore JSON object insertion order", { value: Schema.Json }, ({ value }) => {
  assert.equal(argsFingerprint(value), argsFingerprint(reverseObjectMembers(value)))
})

const response = (spec: Partial<Streamed> = {}): Streamed => ({
  stopped: false,
  response: [],
  toolCalls: [],
  finishReason: "stop",
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  text: "",
  ...spec,
})

const snapshot = (spec: Partial<InvocationSnapshot> = {}): InvocationSnapshot => ({
  task: "test",
  model: fake(() => ({ text: "unused" })),
  messages: [{ role: "user", content: "start" }] as Message[],
  tools: {},
  call: {},
  cacheKey: { toolChoice: "auto", maxOutputTokens: 256, effort: "low" },
  completion: { kind: "text" },
  budget: { maxSteps: 8 },
  ...spec,
})

it.effect("keeps frozen completion tools in the one reserve request and returns did_not_commit", () =>
  Effect.gen(function* () {
    const requests: Message[][] = []
    const options: AgentRunnerOptions = {
      snapshot: snapshot({
        tools: {
          commit: { description: "commit", inputSchema: {}, execute: () => Effect.succeed({ ok: true, value: "ok" }) },
        },
        completion: { kind: "tool", tool: "commit", explorationSteps: 1 },
      }),
      step: ({ messages }) => {
        requests.push([...messages])
        return Effect.succeed(response({ text: "still thinking" }))
      },
    }
    const outcome = yield* runAgent(options)
    assert.equal(outcome.status, "did_not_commit")
    assert.equal(requests.length, 2)
    assert.equal(requests[1].at(-1)?.role, "user")
    assert.match(JSON.stringify(requests[1].slice(-2)), /The stage is incomplete/)
    assert.match(JSON.stringify(requests[1].at(-1)), /reserved final step/)
  }),
)

it.effect("does not execute tool calls from a length-truncated step", () =>
  Effect.gen(function* () {
    let executions = 0
    const options: AgentRunnerOptions = {
      snapshot: snapshot({
        budget: { maxSteps: 1 },
        tools: {
          mutate: {
            description: "mutate",
            inputSchema: {},
            execute: () => {
              executions++
              return Effect.succeed({ ok: true, value: "bad" })
            },
          },
        },
      }),
      step: () =>
        Effect.succeed(
          response({
            finishReason: "length",
            toolCalls: [{ toolCallId: "call-1", toolName: "mutate", input: {} }],
          }),
        ),
    }
    yield* runAgent(options)
    assert.equal(executions, 0)
  }),
)

it.effect("applies onAccepted hooks only when the tool result survives result policy", () =>
  Effect.gen(function* () {
    const applied: string[] = []
    const runRead = (value: string, key: string) =>
      runAgent({
        snapshot: snapshot({
          tools: {
            read: {
              description: "read",
              inputSchema: {},
              execute: (_input, context) => {
                context.onAccepted?.(() => applied.push(key))
                return Effect.succeed({ ok: true, value })
              },
            },
          },
        }),
        step: ({ step }) =>
          Effect.succeed(
            step === 0
              ? response({ toolCalls: [{ toolCallId: key, toolName: "read", input: {} }] })
              : response({ text: "done" }),
          ),
      })
    yield* runRead("complete read", "accepted")
    yield* runRead("x".repeat(20_000), "too-large")
    assert.deepEqual(applied, ["accepted"])
  }),
)

it.effect("returns provider-invalid tool calls to the model without executing them", () =>
  Effect.gen(function* () {
    let executions = 0
    const errors: string[] = []
    const outcome = yield* runAgent({
      snapshot: snapshot({
        budget: { maxSteps: 3 },
        completion: { kind: "tool", tool: "commit", explorationSteps: 2 },
        tools: {
          commit: {
            description: "commit",
            inputSchema: {},
            execute: () => {
              executions++
              return Effect.succeed({ ok: true, value: { accepted: true } })
            },
          },
        },
      }),
      step: ({ step }) =>
        Effect.succeed(
          response({
            toolCalls: [
              step === 0
                ? {
                    toolCallId: "invalid",
                    toolName: "commit",
                    input: { wrong: true },
                    invalid: true,
                    error: new Error("unknown property wrong"),
                  }
                : { toolCallId: "valid", toolName: "commit", input: {} },
            ],
          }),
        ),
      onEvent: (event) => {
        if (event.kind === "tool-end" && !event.result.ok) errors.push(event.result.message)
      },
    })
    assert.equal(outcome.status, "completed")
    assert.equal(executions, 1)
    assert.deepEqual(errors, ["unknown property wrong"])
  }),
)

it.effect("spills large tool output through CAS and provides a stable read_output tool", () =>
  Effect.gen(function* () {
    const values = new Map<string, string>()
    const cas = {
      put: (text: string) => Effect.sync(() => (values.set("hash-1", text), "hash-1")),
      read: (hash: string) => Effect.sync(() => values.get(hash)),
    }
    const calls: string[] = []
    const options: AgentRunnerOptions = {
      cas,
      snapshot: snapshot({
        budget: { maxSteps: 1 },
        tools: {
          large: {
            description: "large",
            inputSchema: {},
            execute: () => Effect.succeed({ ok: true, value: "x".repeat(20_000) }),
          },
        },
      }),
      step: () => Effect.succeed(response({ toolCalls: [{ toolCallId: "call-1", toolName: "large", input: {} }] })),
      onEvent: (event) => {
        if (event.kind === "tool-end") calls.push(toolResultOutput(event.result).value)
      },
    }
    yield* runAgent(options)
    assert.equal(values.size, 1)
    assert.match(calls[0] ?? "", /hash-1/)
    assert.ok((calls[0]?.length ?? Infinity) < 4_000)
    assert.doesNotMatch(calls[0] ?? "", /fullValue/)
  }),
)

it.effect("rejects oversized output without CAS and retains Unicode-safe excerpts when spilling", () =>
  Effect.gen(function* () {
    const noCas = yield* applyToolResultPolicy({ ok: true, value: "x".repeat(20_000) }, "large")
    assert.equal(noCas.ok, false)
    if (!noCas.ok) assert.equal(noCas.code, "result_too_large")
    const cas = {
      put: (text: string) => Effect.succeed((assert.match(text, /終わり/), "hash")),
      read: () => Effect.succeed(undefined),
    }
    const result = yield* applyToolResultPolicy({ ok: true, value: `${"界\n".repeat(9_000)}終わり` }, "large", cas)
    assert.equal(result.ok, true)
    if (result.ok) {
      const excerpt = JSON.stringify(result.value)
      assert.doesNotMatch(excerpt, /\\uD800|\\uDC00/)
      assert.match(excerpt, /read_output/)
      assert.match(excerpt, /終わり/)
    }
  }),
)

it.effect("resumes an approved suspended slot without repeating its sealed model step", () =>
  Effect.gen(function* () {
    const saved: string[] = []
    const store = {
      begin: () => Effect.sync(() => saved.push("begin")),
      stepBoundary: () => Effect.sync(() => saved.push("boundary")),
      suspend: () => Effect.sync(() => saved.push("suspend")),
      settle: () => Effect.sync(() => saved.push("settle")),
    }
    let askExecutions = 0
    let resumedAnswer: unknown
    let modelCalls = 0
    const observedMessages: string[] = []
    const mailbox = makeAgentMailbox()
    const tools = {
      ask: {
        description: "ask",
        inputSchema: {},
        execute: () => Effect.succeed({ ok: true as const, value: "unused" }),
        executeAgent: (_input: unknown, context: { readonly resolution?: AgentResolution }) => {
          askExecutions++
          resumedAnswer = context.resolution && "answer" in context.resolution ? context.resolution.answer : undefined
          return Effect.succeed(
            askExecutions === 1
              ? { kind: "suspend" as const, question: { prompt: "answer?" } }
              : { kind: "result" as const, result: { ok: true as const, value: "approved answer" } },
          )
        },
      },
      commit: {
        description: "commit",
        inputSchema: {},
        execute: () => Effect.succeed({ ok: true as const, value: "done" }),
      },
    }
    const base = {
      snapshot: snapshot({
        tools,
        completion: { kind: "tool" as const, tool: "commit", explorationSteps: 4 },
      }),
      checkpointStore: store,
      mailbox,
      step: (request: Parameters<AgentRunnerOptions["step"]>[0]) => {
        modelCalls++
        if (modelCalls > 1) observedMessages.push(JSON.stringify(request.messages))
        return Effect.succeed(
          modelCalls === 1
            ? response({ response: [{ role: "assistant", content: "earlier model work" }] })
            : modelCalls === 2
              ? response({
                  response: [
                    {
                      role: "assistant",
                      content: [
                        { type: "text", text: "sealed" },
                        { type: "tool-call", toolCallId: "a", toolName: "ask", input: { prompt: "x" } },
                      ],
                    },
                  ],
                  toolCalls: [{ toolCallId: "a", toolName: "ask", input: { prompt: "x" } }],
                })
              : response({ toolCalls: [{ toolCallId: "c", toolName: "commit", input: {} }] }),
        )
      },
    }
    const suspended = yield* runAgent(base)
    assert.equal(suspended.status, "suspended")
    if (suspended.status !== "suspended") return
    assert.deepEqual(saved, ["begin", "boundary", "suspend"])
    mailbox.steer({ role: "user", content: "steer after suspension" })
    const completed = yield* runAgent({
      ...base,
      resume: {
        checkpoint: suspended.checkpoint,
        resolution: { toolCallId: "a", approve: true, answer: "yes" },
      },
    })
    assert.equal(completed.status, "completed")
    assert.equal(askExecutions, 2)
    assert.equal(modelCalls, 3)
    assert.equal(resumedAnswer, "yes")
    assert.match(observedMessages.at(-1) ?? "", /earlier model work/)
    assert.match(observedMessages.at(-1) ?? "", /steer after suspension/)
    assert.match(JSON.stringify(completed.messages), /earlier model work/)
    assert.equal(
      completed.status === "completed"
        ? completed.messages.filter((message) => JSON.stringify(message).includes("sealed")).length
        : -1,
      1,
    )
    assert.deepEqual(saved, ["begin", "boundary", "suspend", "boundary", "settle"])
  }),
)

it.effect("rejects also-completion inspect in Finalize Reserve and accepts only a matching commit", () =>
  Effect.gen(function* () {
    const reserveContexts: Array<{ reserve: boolean; maxSteps?: number }> = []
    const toolEnds: Array<{ kind: string; ok: boolean; code?: string }> = []
    const closingPrompts: string[] = []
    const makeRun = (kind: "inspect" | "commit") =>
      runAgent({
        snapshot: snapshot({
          budget: { maxSteps: 1 },
          completion: {
            kind: "tool",
            tool: "commit",
            also: { tool: "code_run", when: (value) => (value as { kind?: string }).kind === "commit" },
            explorationSteps: 0,
          },
          tools: {
            commit: {
              description: "commit",
              inputSchema: {},
              execute: () => Effect.succeed({ ok: true, value: "done" }),
            },
            code_run: {
              description: "run code",
              inputSchema: {},
              probe: true,
              execute: (_input, context) => {
                reserveContexts.push({ reserve: context.finalizeReserve, maxSteps: context.maxSteps })
                return Effect.succeed({ ok: true, value: { kind } })
              },
            },
          },
        }),
        step: ({ messages }) => {
          closingPrompts.push(JSON.stringify(messages.at(-1)))
          return Effect.succeed(
            response({ toolCalls: [{ toolCallId: `call-${kind}`, toolName: "code_run", input: {} }] }),
          )
        },
        onEvent: (event) => {
          if (event.kind === "tool-end")
            toolEnds.push({ kind, ok: event.result.ok, ...(!event.result.ok && { code: event.result.code }) })
        },
      })
    const inspect = yield* makeRun("inspect")
    const commit = yield* makeRun("commit")
    assert.equal(inspect.status, "did_not_commit")
    assert.equal(commit.status, "completed")
    assert.deepEqual(toolEnds, [
      { kind: "inspect", ok: false, code: "finalize_only" },
      { kind: "commit", ok: true },
    ])
    assert.match(closingPrompts[0] ?? "", /code_run inspect is closed/)
    assert.deepEqual(reserveContexts, [
      { reserve: true, maxSteps: 1 },
      { reserve: true, maxSteps: 1 },
    ])
  }),
)

it.effect("runs only the first successful completion call and closes later slots with errors", () =>
  Effect.gen(function* () {
    let commits = 0
    const ended: Array<{ id: string; ok: boolean }> = []
    const outcome = yield* runAgent({
      snapshot: snapshot({
        completion: { kind: "tool", tool: "commit", explorationSteps: 0 },
        tools: {
          commit: {
            description: "commit",
            inputSchema: {},
            execute: () => {
              commits++
              return Effect.succeed({ ok: true, value: { committed: true } })
            },
          },
        },
      }),
      step: () =>
        Effect.succeed(
          response({
            toolCalls: [
              { toolCallId: "commit-1", toolName: "commit", input: {} },
              { toolCallId: "commit-2", toolName: "commit", input: {} },
            ],
          }),
        ),
      onEvent: (event) => {
        if (event.kind === "tool-end") ended.push({ id: event.toolCallId, ok: event.result.ok })
      },
    })
    assert.equal(outcome.status, "completed")
    assert.equal(commits, 1)
    assert.deepEqual(ended, [
      { id: "commit-1", ok: true },
      { id: "commit-2", ok: false },
    ])
  }),
)

it.effect("enforces the per-tool idle clock independently of its execution ceiling", () =>
  Effect.gen(function* () {
    const endings: unknown[] = []
    const fiber = yield* runAgent({
      snapshot: snapshot({
        budget: { maxSteps: 1 },
        tools: {
          stalled: {
            description: "stalled tool",
            inputSchema: {},
            idleMs: 5,
            execMs: 500,
            execute: () => Effect.never,
          },
        },
      }),
      step: () => Effect.succeed(response({ toolCalls: [{ toolCallId: "idle", toolName: "stalled", input: {} }] })),
      onEvent: (event) => {
        if (event.kind === "tool-end") endings.push(event.result)
      },
    }).pipe(Effect.forkChild)
    yield* TestClock.adjust(5)
    yield* Fiber.join(fiber)
    assert.match(JSON.stringify(endings), /idle timeout/)
  }),
)

it.effect("drains the final throttled progress update before tool-end", () =>
  Effect.gen(function* () {
    const order: string[] = []
    yield* runAgent({
      snapshot: snapshot({
        budget: { maxSteps: 1 },
        tools: {
          progress: {
            description: "progress tool",
            inputSchema: {},
            execute: (_input, context) => {
              context.onUpdate({ label: "first" })
              context.onUpdate({ label: "final" })
              return Effect.succeed({ ok: true, value: "done" })
            },
          },
        },
      }),
      step: () =>
        Effect.succeed(response({ toolCalls: [{ toolCallId: "progress", toolName: "progress", input: {} }] })),
      onEvent: (event) => {
        if (event.kind === "tool-update") order.push(`update:${event.progress.label}`)
        if (event.kind === "tool-end") order.push("end")
      },
    })
    assert.deepEqual(order, ["update:first", "update:final", "end"])
  }),
)

it.effect("stops an active Effect tool promptly when the run signal aborts", () =>
  Effect.gen(function* () {
    const controller = new AbortController()
    const outcome = yield* runAgent({
      signal: controller.signal,
      snapshot: snapshot({
        budget: { maxSteps: 1 },
        tools: {
          waiting: {
            description: "waiting tool",
            inputSchema: {},
            execMs: 60_000,
            execute: () => {
              setTimeout(() => controller.abort(), 5)
              return Effect.never
            },
          },
        },
      }),
      step: () => Effect.succeed(response({ toolCalls: [{ toolCallId: "wait", toolName: "waiting", input: {} }] })),
    })
    assert.equal(outcome.status, "stopped")
  }),
)

it("drains steering before follow-up messages at safe batch boundaries", () => {
  const mailbox = makeAgentMailbox()
  mailbox.followUp({ role: "user", content: "later" })
  mailbox.steer({ role: "user", content: "change direction" })
  assert.deepEqual(
    mailbox.takeBoundary(true).map((m) => m.content),
    ["change direction"],
  )
  assert.deepEqual(
    mailbox.takeBoundary(false).map((m) => m.content),
    ["later"],
  )
})

it("zoned, markLoopBreakpoints, compileCache, and uncompileCache preserve non-wire SourceRef provenance", () => {
  const source = { kind: "runtime" as const, path: "agent.followUp", label: "Follow-up" }
  const msg = tagMessageSource({ role: "user" as const, content: "follow up" }, source)
  assert.deepEqual(msg, { role: "user", content: "follow up" })
  assert.equal(JSON.stringify(msg), JSON.stringify({ role: "user", content: "follow up" }))
  const marked = markLoopBreakpoints([zoned({ role: "user", content: "first" }, "static"), msg], 0, false)
  assert.deepEqual(messageSourceOf(marked[1]), source)
  const compiled = compileCache({ format: "anthropic", cadence: "session" }, marked)
  assert.deepEqual(messageSourceOf(compiled.messages[1]), source)
  const uncompiled = uncompileCache(compiled.messages)
  assert.deepEqual(messageSourceOf(uncompiled[1]), source)
})

it.effect("an approval cannot revive a tool withdrawn during suspension", () =>
  Effect.gen(function* () {
    let executions = 0
    const spec: AgentRunnerOptions = {
      snapshot: snapshot({
        tools: {
          remote: {
            description: "External request",
            inputSchema: {},
            execute: () => assert.fail("unexpected execution"),
            executeAgent: () => {
              executions++
              return Effect.succeed({ kind: "suspend", question: { prompt: "Approve?" } })
            },
          },
        },
      }),
      step: ({ step }) => {
        const call = { toolCallId: "r", toolName: "remote", input: {} }
        return Effect.succeed(
          step
            ? response({ text: "finished" })
            : response({
                response: [{ role: "assistant", content: [{ type: "tool-call", ...call }] }],
                toolCalls: [call],
              }),
        )
      },
    }
    const pending = yield* runAgent(spec)
    assert.equal(pending.status, "suspended")
    if (pending.status !== "suspended") return
    yield* Effect.forEach([false, "unavailable"] as const, (permission) =>
      Effect.gen(function* () {
        const events: string[] = []
        const done: AgentOutcome = yield* runAgent({
          ...spec,
          resume: { checkpoint: pending.checkpoint, resolution: { toolCallId: "r", approve: true, waitMs: 90 } },
          revalidate: () => Effect.succeed(permission),
          onEvent: (event) => {
            if (event.kind === "tool-start") events.push(event.kind)
            if (event.kind === "tool-end" && !event.result.ok) {
              assert.equal(event.waitMs, 90)
              events.push(event.result.code)
            }
          },
        })
        assert.equal(done.status, "completed")
        assert.deepEqual(events, [permission === false ? "denied" : "unavailable"])
        assert.equal(executions, 1)
      }),
    )
  }),
)
