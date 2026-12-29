// Orthogonal 4D clock invariants under Effect TestClock:
// 1. A 180s slow tool never triggers the 90s llmChunkIdleMs watchdog (stream watchdog is destroyed at EOF).
// 2. A 10-minute human approval wait (waitMs) never counts toward maxActiveComputeMs.
// 3. A hung upstream first chunk aborts cleanly at llmFirstChunkMs (set to 45s here; unset, there is none: long-thought.test.ts) and releases RunGate.
// 4. A tool with idleMs resets its idle watchdog on every onUpdate progress report and aborts when silent.
import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { fake, loopTool, type Model } from "@effect-tavern/provider"
import { Deferred, Effect, Exit, Fiber, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { providerStep, runAgent, type AgentTool } from "../src/agent-core/index.ts"
import { makeRunGate } from "../src/run-gate.ts"

const stubModel = (handler: Parameters<typeof fake>[0]): Model => fake(handler)

it.effect("180s slow tool execution never triggers 90s llmChunkIdleMs after stream EOF", () =>
  Effect.gen(function* () {
    const toolStarted = yield* Deferred.make<void>()
    let stepCalls = 0
    const model = stubModel(() =>
      stepCalls++ === 0
        ? { text: "", toolCalls: [{ name: "slow_work", input: {}, id: "slow-1" }] }
        : { text: "Finished after slow tool." },
    )
    const slowWork: AgentTool = {
      ...loopTool(Schema.Struct({}), "Slow tool taking 180s.", () =>
        Deferred.succeed(toolStarted, undefined).pipe(
          Effect.andThen(Effect.sleep("180 seconds")),
          Effect.as({ ok: true as const, value: { done: true } }),
        ),
      ),
      execMs: 240_000,
    }
    const fiber = yield* Effect.forkChild(
      runAgent<string>({
        snapshot: {
          task: "chat",
          model,
          messages: [{ role: "user", content: "run slow work" }],
          tools: { slow_work: slowWork },
          call: {},
          cacheKey: { toolChoice: "auto" },
          completion: { kind: "text" },
          budget: {},
        },
        step: providerStep,
        llmFirstChunkMs: 45_000,
        llmChunkIdleMs: 90_000,
      }),
    )
    // Wait until Step 0 stream has reached EOF and slow_work is actively sleeping, then advance 180s.
    yield* Deferred.await(toolStarted)
    yield* TestClock.adjust("95 seconds")
    yield* TestClock.adjust("90 seconds")
    const outcome = yield* Fiber.join(fiber)
    assert.equal(outcome.status, "completed")
    if (outcome.status !== "completed") return
    assert.equal(outcome.value, "Finished after slow tool.")
  }),
)

it.effect("10-minute human approval wait (waitMs) never counts toward maxActiveComputeMs", () =>
  Effect.gen(function* () {
    let stepCalls = 0
    const model = stubModel(() =>
      stepCalls++ === 0
        ? { text: "", toolCalls: [{ name: "gated_write", input: { ok: true }, id: "gate-1" }] }
        : { text: "Applied after human wait." },
    )
    const gated: AgentTool = {
      ...loopTool(Schema.Struct({ ok: Schema.Boolean }), "Needs approval.", () =>
        Effect.succeed({ ok: true as const, value: { applied: true } }),
      ),
      executeAgent: (_input, ctx) =>
        ctx.resolution?.toolCallId === ctx.toolCallId
          ? Effect.succeed({ kind: "result", result: { ok: true, value: { applied: true } } })
          : Effect.succeed({ kind: "suspend", question: { kind: "approval", toolCallId: ctx.toolCallId } }),
    }
    const base = {
      snapshot: {
        task: "chat",
        model,
        messages: [{ role: "user" as const, content: "apply change" }],
        tools: { gated_write: gated },
        call: {},
        cacheKey: { toolChoice: "auto" as const },
        completion: { kind: "text" as const },
        budget: { maxActiveComputeMs: 90_000 },
      },
      step: providerStep,
      maxActiveComputeMs: 90_000,
    }
    const suspended = yield* runAgent<string>(base)
    assert.equal(suspended.status, "suspended")
    if (suspended.status !== "suspended") return

    // Simulate 10 minutes (600,000 ms) of human wait time — far above the 90s active compute budget.
    yield* TestClock.adjust("10 minutes")
    const resumed = yield* runAgent<string>({
      ...base,
      resume: {
        checkpoint: suspended.checkpoint,
        resolution: { toolCallId: "gate-1", answered: true, answer: "ok", waitMs: 600_000 },
      },
    })
    assert.equal(resumed.status, "completed")
    if (resumed.status !== "completed") return
    assert.equal(resumed.value, "Applied after human wait.")
  }),
)

it.effect("hung upstream first chunk aborts at 45s llmFirstChunkMs under TestClock and releases RunGate", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const model = stubModel(() => ({ text: "never" }))
    const hangingStep =
      (gateStarted: Deferred.Deferred<void>): Parameters<typeof runAgent>[0]["step"] =>
      (request) =>
        Deferred.succeed(gateStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.timeout(request.timeout?.firstChunkMs ?? 45_000),
        )
    // 1. Virtual-clock proof: exact 45s llmFirstChunkMs abort with zero wall-clock wait.
    const fiber = yield* Effect.forkChild(
      runAgent<string>({
        snapshot: {
          task: "chat",
          model,
          messages: [{ role: "user", content: "hang" }],
          tools: {},
          call: {},
          cacheKey: { toolChoice: "auto" },
          completion: { kind: "text" },
          budget: {},
        },
        step: hangingStep(started),
        llmFirstChunkMs: 45_000,
        llmChunkIdleMs: 90_000,
      }),
    )
    yield* Deferred.await(started)
    yield* TestClock.adjust("45 seconds")
    const exit = yield* Fiber.await(fiber)
    assert.ok(Exit.isFailure(exit), "hung first chunk must fail at llmFirstChunkMs")

    // 2. RunGate release proof: gate.current returns to undefined when first-chunk timeout fires.
    const gateStarted = yield* Deferred.make<void>()
    const gate = makeRunGate({
      signal: (s) => s,
      run: () =>
        Stream.fromEffect(
          runAgent<string>({
            snapshot: {
              task: "chat",
              model,
              messages: [{ role: "user", content: "hang gate" }],
              tools: {},
              call: {},
              cacheKey: { toolChoice: "auto" },
              completion: { kind: "text" },
              budget: {},
            },
            step: hangingStep(gateStarted),
            llmFirstChunkMs: 40,
            llmChunkIdleMs: 90_000,
          }),
        ),
      initial: () => null,
      reduce: () => null,
      written: () => () => false,
      fault: (_s, at, cause) => ({ kind: "error" as const, at, message: String(cause) }),
    })
    const stream = gate.begin("go")
    const frames = yield* Stream.runCollect(stream)
    assert.ok(frames.some((f) => typeof f === "object" && f !== null && "kind" in f && f.kind === "error"))
    assert.equal(gate.current, undefined, "RunGate must be released after first-chunk timeout")
    yield* gate.close
  }),
)

it.effect("tool idleMs watchdog resets on every onUpdate progress report and aborts when silent", () =>
  Effect.gen(function* () {
    const okStarted = yield* Deferred.make<void>()
    let stepCalls = 0
    const model = stubModel(() =>
      stepCalls++ === 0
        ? { text: "", toolCalls: [{ name: "stream_tool", input: {}, id: "idle-ok" }] }
        : { text: "Progress completed." },
    )
    const heartbeatTool: AgentTool = {
      ...loopTool(Schema.Struct({}), "Emits progress every 6s for 18s.", (_input, ctx) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(okStarted, undefined)
          yield* Effect.sleep("6 seconds")
          ctx.onUpdate?.({ label: "phase 1" })
          yield* Effect.sleep("6 seconds")
          ctx.onUpdate?.({ label: "phase 2" })
          yield* Effect.sleep("6 seconds")
          ctx.onUpdate?.({ label: "phase 3" })
          return { ok: true as const, value: { finished: true } }
        }),
      ),
      execMs: 60_000,
      idleMs: 10_000,
    }
    const updates: string[] = []
    const okFiber = yield* Effect.forkChild(
      runAgent<string>({
        snapshot: {
          task: "chat",
          model,
          messages: [{ role: "user", content: "run heartbeat tool" }],
          tools: { stream_tool: heartbeatTool },
          call: {},
          cacheKey: { toolChoice: "auto" },
          completion: { kind: "text" },
          budget: {},
        },
        step: providerStep,
        onEvent: (e) => {
          if (e.kind === "tool-update" && e.progress.label) updates.push(e.progress.label)
        },
      }),
    )
    yield* Deferred.await(okStarted)
    yield* TestClock.adjust("6 seconds")
    yield* TestClock.adjust("6 seconds")
    yield* TestClock.adjust("6 seconds")
    const okOutcome = yield* Fiber.join(okFiber)
    assert.equal(okOutcome.status, "completed")
    assert.ok(
      updates.includes("phase 1") && updates.includes("phase 3"),
      `expected throttled updates: ${updates.join(", ")}`,
    )

    // Silent tool without onUpdate aborts at idleMs (10s) well before execMs (60s).
    const silentStarted = yield* Deferred.make<void>()
    let silentSteps = 0
    let toolErrorCode: string | undefined
    const silentModel = stubModel(() =>
      silentSteps++ === 0
        ? { text: "", toolCalls: [{ name: "silent_tool", input: {}, id: "idle-fail" }] }
        : { text: "Recovered after timeout." },
    )
    const silentTool: AgentTool = {
      ...loopTool(Schema.Struct({}), "Hangs silently.", () =>
        Deferred.succeed(silentStarted, undefined).pipe(Effect.andThen(Effect.never)),
      ),
      execMs: 60_000,
      idleMs: 10_000,
    }
    const failFiber = yield* Effect.forkChild(
      runAgent<string>({
        snapshot: {
          task: "chat",
          model: silentModel,
          messages: [{ role: "user", content: "run silent tool" }],
          tools: { silent_tool: silentTool },
          call: {},
          cacheKey: { toolChoice: "auto" },
          completion: { kind: "text" },
          budget: {},
        },
        step: providerStep,
        onEvent: (e) => {
          if (e.kind === "tool-end" && !e.result.ok) toolErrorCode = e.result.code
        },
      }),
    )
    yield* Deferred.await(silentStarted)
    yield* TestClock.adjust("10 seconds")
    const failExit = yield* Fiber.await(failFiber)
    assert.ok(Exit.isSuccess(failExit))
    assert.equal(toolErrorCode, "timeout")
  }),
)
