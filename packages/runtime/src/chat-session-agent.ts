import type { CallOptions, Message, Model } from "@effect-tavern/provider/src/call.ts"
import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import { ModelError, readFault } from "@effect-tavern/provider/src/fault.ts"
import { deliveredStep } from "@effect-tavern/provider/src/tool-deliver.ts"
import type { Streamed } from "@effect-tavern/provider/src/tool-step.ts"
import { Cause, Effect, Exit, Option, Schema } from "effect"
import {
  providerStep,
  runAgent,
  type AgentCheckpoint,
  type AgentResolution,
  type AgentTool,
} from "./agent-core/index.ts"
import type { ChatBodies } from "./attachment-cas.ts"
import { chatResult, toolFact, type ChatCatalog, type ChatSignal } from "./chat-tools.ts"
import { ChatQuestion, type ChatRunView, type ChatStreamEvent } from "./chat-protocol.ts"
import type { ChatSettings, ChatTurn, ChatTurnStatus } from "./chat.ts"
import type { ChatStore } from "./chat-store.ts"
import { NodeId, ObjectId } from "./ids.ts"
import * as Log from "./log.ts"
import { Rejected } from "./rejected.ts"
import { hashUtf8 } from "./storage.ts"
import { verdictFor } from "./catalog/authorize.ts"
import { wireToolName } from "./catalog/op.ts"
import type { GuardedOp } from "./catalog/execute.ts"
import { chatAgentTools } from "./chat-agent-tools.ts"
import { chatTurnProse } from "./chat.ts"
import { trackChatCalls } from "./chat-calls.ts"
import type { MessageTrace } from "./trace.ts"

type Signal = ChatSignal & { readonly aborted?: () => boolean }
type Prepared = {
  readonly node: ChatTurn
  readonly model: Model
  readonly request: {
    readonly messages: readonly Message[]
    readonly traces?: readonly MessageTrace[]
    readonly window: import("./budget.ts").WindowView
  }
  readonly sessionId?: string
  readonly options: CallOptions
  readonly settings: ChatSettings
  readonly ops: readonly GuardedOp<unknown>[]
  readonly foreign: readonly import("./external-mcp.ts").ForeignTool[]
  readonly grant?: import("./chat.ts").ChatIncidentGrant
  readonly blobs: Map<ObjectId, string>
}

export const runChatAgent = (spec: {
  readonly p: Prepared
  readonly id: NodeId
  readonly lease: string
  readonly tracker: ReturnType<typeof trackChatCalls>
  readonly signal: Signal
  readonly store: ChatStore
  readonly catalog?: ChatCatalog
  readonly bodies: ChatBodies
  readonly emit: (event: import("./chat-session.ts").ChatEvent) => void
  readonly say: (event: ChatStreamEvent) => void
  readonly file: (written: Log.Written<ChatTurn>, checkpoint?: AgentCheckpoint | null) => ChatStreamEvent
  readonly log: () => Log.Log<ChatTurn>
  readonly now: () => ChatTurn
  readonly view: () => ChatRunView
  readonly settings: () => ChatSettings
  readonly patchSettings: (patch: import("./chat.ts").ChatSettingsPatch) => unknown
  readonly resume?: { readonly checkpoint: AgentCheckpoint; readonly resolution: AgentResolution }
}): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const { p, id, lease, tracker, signal, store, catalog, bodies, emit, say, file, log, now, view } = spec
    const tools: Readonly<Record<string, AgentTool>> = p.node.run?.activeTools?.length
      ? yield* chatAgentTools({
          enableAutoApply: () => spec.patchSettings({ autoApply: true }),
          foreign: p.foreign,
          lease,
          format: p.model.format,
          catalog,
          ops: p.ops,
          changes: { announce: (changes) => Effect.sync(() => emit({ kind: "changed", changes })) },
          scope: () => {
            const current = spec.settings()
            return current.mode !== "agent" ? "readonly" : current.autoApply ? "admin" : "workspace"
          },
          grant: p.grant,
          bodies,
        })
      : {}
    const checkpointStore = {
      begin: (_checkpoint: AgentCheckpoint) => Effect.void,
      stepBoundary: (_checkpoint: AgentCheckpoint) => Effect.sync(() => say(file(Log.replace(log(), now()), null))),
      suspend: (checkpoint: AgentCheckpoint) =>
        Effect.sync(() => {
          say(file(Log.replace(log(), { ...now(), status: "suspended" }), checkpoint))
          const waiting = checkpoint.slots.find(
            (slot): slot is Extract<AgentCheckpoint["slots"][number], { state: "awaiting_input" }> =>
              slot.state === "awaiting_input",
          )
          if (waiting) say({ kind: "tool-start", node: id, step: checkpoint.step, toolCallId: waiting.toolCallId })
        }),
      settle: (_checkpoint: AgentCheckpoint, result: import("./agent-core/index.ts").AgentOutcome) =>
        Effect.sync(() => {
          const contentFiltered = finish === "content-filter" && chatTurnProse(now()).trim().length > 0
          const status: ChatTurnStatus = contentFiltered
            ? "truncated"
            : result.status === "completed"
              ? "generated"
              : result.status === "stopped"
                ? "stopped"
                : result.status === "budget_exhausted"
                  ? "truncated"
                  : result.status === "did_not_commit"
                    ? "failed"
                    : "suspended"
          const current = now()
          const turn = {
            ...current,
            status,
            ...(result.status === "stopped" && {
              steps: current.steps.map((step) => ({
                parts: step.parts.map((part) =>
                  part.type === "tool-call" && part.call.status === "aborted"
                    ? { ...part, call: { ...part.call, error: { code: "aborted", message: "the run was stopped" } } }
                    : part,
                ),
              })),
            }),
            ...(contentFiltered && { truncation: "content-filter" as const }),
            ...(result.status === "budget_exhausted" && { truncation: result.reason as ChatTurn["truncation"] }),
          }
          const stats = tracker.settle(undefined, () => chatTurnProse(turn))
          say(file(Log.replace(log(), { ...turn, stats: { ...stats, waitMs: view().turn?.stats?.waitMs ?? 0 } }), null))
        }),
    }
    const snapshot = {
      role: "chat",
      model: p.model,
      messages: p.request.messages,
      tools,
      call: p.options,
      cacheKey: {
        toolChoice: "auto" as const,
        ...(p.node.run?.sampling?.maxOutputTokens !== undefined && {
          maxOutputTokens: p.node.run.sampling.maxOutputTokens,
        }),
        ...(p.node.run?.effort && { effort: p.node.run.effort }),
      },
      completion: { kind: "text" as const },
      budget: { maxIdenticalToolSteps: 2 },
    }
    const step = (request: Parameters<typeof providerStep>[0], halt: AbortSignal): Effect.Effect<Streamed, unknown> => {
      const call = {
        ...request.snapshot.call,
        onSend: (compiled: CompiledCache) => tracker.sent(request.step, compiled.messages, compiled.breakpoints),
      }
      if (request.snapshot.call.deliver === "tool")
        return deliveredStep(
          request.snapshot.model,
          request.step,
          request.messages,
          call,
          (messages) => tracker.sent(request.step, messages),
          request.emit,
          halt,
        )
      return providerStep({ ...request, snapshot: { ...request.snapshot, call } }, halt)
    }
    const starts = new Map<number, number>()
    const toolStarts = new Map<string, number>()
    let finish: string | undefined
    const onEvent = (event: import("./agent-core/index.ts").AgentEvent) => {
      if (signal.aborted?.()) return
      if (event.kind === "step-start") {
        starts.set(event.step, Date.now())
        tracker.start(event.step, event.messages)
        say({ kind: "step", node: id, step: event.step })
      } else if (event.kind === "step-end") {
        finish = event.result.finishReason
        say(
          tracker.end(
            {
              step: event.step,
              response: event.result.response,
              usage: event.result.usage,
              finishReason: event.result.finishReason,
              ms: Date.now() - (starts.get(event.step) ?? Date.now()),
            },
            id,
          ),
        )
      } else if (event.kind === "reasoning") {
        const { providerOptions, ...rest } = event
        say({ ...rest, node: id, ...(providerOptions && { providerOptions: providerOptions as never }) })
      } else if (event.kind === "text") say({ ...event, node: id })
      else if (event.kind === "tool-input")
        say({
          kind: "tool-input",
          node: id,
          step: event.step,
          part: event.part,
          toolCallId: event.toolCallId,
          name: event.name,
        })
      else if (event.kind === "tool-call") say({ ...event, node: id, input: event.input as Schema.Json })
      else if (event.kind === "tool-start") {
        toolStarts.set(event.toolCallId, Date.now())
        say({ kind: "tool-start", node: id, step: event.step, toolCallId: event.toolCallId })
      } else if (event.kind === "tool-update")
        say({ kind: "tool-update", node: id, step: event.step, toolCallId: event.toolCallId, ...event.progress })
      else if (event.kind === "tool-end") {
        const live = view().turn?.steps[event.step]?.parts.find(
          (part) => part.type === "tool-call" && part.call.toolCallId === event.toolCallId,
        )
        const status = event.result.ok
          ? "completed"
          : event.result.code === "denied"
            ? "denied"
            : event.result.code === "aborted"
              ? "aborted"
              : "failed"
        say({
          kind: "tool-end",
          node: id,
          step: event.step,
          call: toolFact({
            toolCallId: event.toolCallId,
            name: event.name,
            input: live?.type === "tool-call" ? live.call.input : null,
            result: event.result,
            status,
            replayed: false,
            ms: Date.now() - (toolStarts.get(event.toolCallId) ?? Date.now()),
            ...(event.waitMs !== undefined && { waitMs: event.waitMs }),
          }),
        })
      }
    }
    const cas = p.node.run?.activeTools?.includes("read_output")
      ? {
          put: (text: string) =>
            Effect.sync(() => {
              const hash = ObjectId.make(hashUtf8(text))
              p.blobs.set(hash, text)
              return hash
            }),
          read: (hash: string) => Effect.sync(() => bodies.read(ObjectId.make(hash))),
        }
      : undefined
    const runOptions = {
      snapshot,
      ...(p.sessionId && { sessionId: p.sessionId }),
      step,
      ...(cas && { cas }),
      checkpointStore,
      onEvent,
      rewriteResult: chatResult({ put: bodies.keepOutput }),
      revalidate: (slot: import("./agent-core/index.ts").AgentToolSlot) =>
        Effect.sync(() => {
          const current = spec.settings()
          const scope = current.mode !== "agent" ? "readonly" : current.autoApply ? "admin" : "workspace"
          const op = p.ops.find((candidate) => wireToolName(candidate.name) === slot.name)
          if (op) return verdictFor(op.effects, scope).verdict !== "deny"
          const remote = p.foreign.find((candidate) => candidate.wire === slot.name)
          if (remote) return remote.server.trusted || verdictFor({ reachesOutside: true }, scope).verdict !== "deny"
          return slot.name === "read_output" || slot.name === "ask_user"
        }),
    }
    const controller = new AbortController()
    const drive = (resume?: {
      readonly checkpoint: AgentCheckpoint
      readonly resolution: AgentResolution
    }): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const result = yield* runAgent({ ...runOptions, signal: controller.signal, ...(resume && { resume }) })
        if (result.status !== "suspended") return
        const waiting = result.checkpoint.slots.find(
          (slot): slot is Extract<AgentCheckpoint["slots"][number], { state: "awaiting_input" }> =>
            slot.state === "awaiting_input",
        )
        if (!waiting)
          return yield* Effect.fail(new Rejected({ message: "AgentCore suspended without an awaiting input slot" }))
        const question = yield* Schema.decodeUnknownEffect(ChatQuestion)(waiting.question)
        const before = signal.waitMs?.() ?? 0
        const answer = yield* signal.ask(question)
        const elapsed = Math.max(0, (signal.waitMs?.() ?? before) - before)
        if (Option.isNone(answer) && signal.aborted?.()) return
        const saved = store.checkpoints?.().find((item) => item.node === id && item.runId === result.checkpoint.runId)
        const claimed = saved && store.claimCheckpoint?.(id, saved.runId, saved.generation)
        if (!claimed)
          return yield* Effect.fail(new Rejected({ message: `node ${id}: suspended checkpoint was already claimed` }))
        const checkpoint = { ...result.checkpoint, generation: claimed.generation }
        if (Option.isNone(answer)) {
          if (signal.stopped()) {
            say({
              kind: "tool-end",
              node: id,
              step: checkpoint.step,
              call: toolFact({
                toolCallId: waiting.toolCallId,
                name: waiting.name,
                input: waiting.input,
                result: { ok: false, code: "aborted", message: "the run was stopped" },
                status: "aborted",
                replayed: false,
                ms: 0,
                waitMs: elapsed,
              }),
            })
            const turn = now()
            const stats = tracker.settle(undefined, () => chatTurnProse(turn))
            say(
              file(
                Log.replace(log(), {
                  ...turn,
                  status: "stopped",
                  stats: { ...stats, waitMs: turn.stats?.waitMs ?? 0 },
                }),
                null,
              ),
            )
            return
          }
          return yield* drive({
            checkpoint,
            resolution: {
              toolCallId: waiting.toolCallId,
              approve: false,
              feedback: question.kind === "choice" ? "Nobody is available to answer." : "nobody answered",
              stop: true,
              ...(question.kind === "choice" && { code: "unavailable" }),
              ...(elapsed > 0 && { waitMs: elapsed }),
            },
          })
        }
        const reply = answer.value
        const resolution: AgentResolution =
          reply.kind === "approval"
            ? {
                toolCallId: waiting.toolCallId,
                approve: reply.approve,
                ...(!reply.approve && {
                  ...(reply.feedback?.trim() && { feedback: reply.feedback.trim() }),
                  stop: !reply.feedback?.trim(),
                }),
                answer: reply,
                ...(elapsed > 0 && { waitMs: elapsed }),
              }
            : { toolCallId: waiting.toolCallId, approve: true, answer: reply, ...(elapsed > 0 && { waitMs: elapsed }) }
        return yield* drive({ checkpoint, resolution })
      })
    const exit = yield* Effect.exit(
      Effect.raceFirst(
        drive(spec.resume),
        signal.onStop.pipe(
          Effect.tap(() => Effect.sync(() => controller.abort())),
          Effect.andThen(Effect.never),
        ),
      ),
    )
    if (Exit.isSuccess(exit) || signal.stopped()) return
    const found = Cause.findErrorOption(exit.cause)
    if (found._tag === "None") {
      if (!Cause.hasInterruptsOnly(exit.cause)) {
        const stats = tracker.settle(undefined, () => chatTurnProse(now()))
        say(
          file(
            Log.replace(log(), { ...now(), status: "failed", stats, fault: readFault(Cause.squash(exit.cause)) }),
            null,
          ),
        )
      }
      return yield* Effect.failCause(exit.cause)
    }
    const error = found.value instanceof ModelError ? found.value : undefined
    if (error && finish === "content-filter" && chatTurnProse(now()).trim()) {
      const stats = tracker.settle(error, () => chatTurnProse(now()))
      say(file(Log.replace(log(), { ...now(), status: "truncated", truncation: "content-filter", stats }), null))
      return
    }
    const stats = tracker.settle(error, () => chatTurnProse(now()))
    say(file(Log.replace(log(), { ...now(), status: "failed", stats, fault: readFault(error ?? found.value) }), null))
    return yield* Effect.fail(error ?? found.value)
  })
