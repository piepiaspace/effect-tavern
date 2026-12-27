import { Cause, Schema, Stream } from "effect"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import type { ChatInput, ChatSettings, ChatSettingsPatch, ChatTurn } from "./chat.ts"
import { settleSteps } from "./chat-fold.ts"
import type { ChatCheckpoint, ChatFiled, ChatStore } from "./chat-store.ts"
import {
  chatCommandAt,
  chatFailure,
  decodeChatCommand,
  ChatQuestion,
  type ChatAnswer,
  type ChatCommand,
  type ChatInherited,
  type ChatRunView,
  type ChatStreamEvent,
  type ChatTimeline,
  type ChatWireAnswer,
} from "./chat-protocol.ts"
import type { ChatEvent, ChatError } from "./chat-session.ts"
import type { PublicRunCommand, ResumeCommand, RunCommand } from "./chat-session-plan.ts"
import { acceptsAnswer } from "./chat-ask.ts"
import type { RevisionClock } from "./revision.ts"
import { checkRevision, type Revision } from "./revision.ts"
import type { ChatSignal } from "./chat-tools.ts"
import * as Log from "./log.ts"
import type { AgentCheckpoint, AgentResolution } from "./agent-core/index.ts"
import { NodeId, RunId } from "./ids.ts"
import { Rejected } from "./rejected.ts"
import { detach } from "./attachment-cas.ts"

type SessionSignal = ChatSignal & { readonly aborted?: () => boolean }
type Inner = ReturnType<typeof import("./log.ts").hold<ChatTurn, ChatFiled>>

export const chatSessionApi = <P>(spec: {
  readonly inner: Inner
  readonly store: ChatStore
  readonly clock: RevisionClock
  readonly commit: (written: Log.Written<ChatTurn>, meta?: ChatFiled) => Extract<ChatStreamEvent, { kind: "change" }>
  readonly get: (id: NodeId) => ChatTurn
  readonly getSettings: () => import("./chat.ts").ChatSettings
  readonly perform: (command: ChatCommand, signal?: SessionSignal) => Stream.Stream<ChatEvent, ChatError>
  readonly write: (command: Exclude<ChatCommand, RunCommand | { kind: "steer" | "followUp" }>) => ChatStreamEvent
  readonly deliver: (kind: "steer" | "followUp", input: ChatInput) => boolean
  readonly patchSettings: (
    patch: ChatSettingsPatch,
    expectedRevision?: Revision,
  ) => { readonly settings: ChatSettings; readonly revision: Revision }
  readonly inherited: () => ChatInherited
  readonly prepare: (command: PublicRunCommand, onExchange: OnExchange) => P
  readonly prepared: WeakMap<PublicRunCommand, (observe: OnExchange) => P>
  readonly resumed: WeakSet<object>
  readonly fold: (view: ChatRunView, event: ChatEvent) => ChatRunView
  readonly start: ChatRunView
}): {
  readonly log: Inner["log"]
  readonly settings: import("./chat.ts").ChatSettings
  readonly revision: RevisionClock["now"]
  readonly stripAttachment: (id: NodeId, hash: string) => { node: ChatTurn; revision: Revision } | undefined
  readonly perform: typeof spec.perform
  readonly write: typeof spec.write
  readonly deliver: typeof spec.deliver
  readonly stopSuspended: (runId?: RunId) => "halted" | null
  readonly patchSettings: typeof spec.patchSettings
  readonly inherited: typeof spec.inherited
  readonly timeline: () => ChatTimeline
  readonly command: (raw: unknown) => ChatCommand
  readonly resume: (answer: ChatWireAnswer) => ChatCommand
  readonly adapter: {
    accepts: typeof acceptsAnswer
    signal: (signal: ChatSignal, aborted: () => boolean) => SessionSignal
    run: typeof spec.perform
    initial: () => ChatRunView
    reduce: (view: ChatRunView, event: ChatEvent) => ChatRunView
    written: (command: ChatCommand) => () => boolean
    fault: (
      _view: ChatRunView,
      at: number,
      cause: Cause.Cause<unknown>,
    ) => { kind: "error"; at: number; message: string }
  }
} => ({
  get log() {
    return spec.inner.log
  },
  get settings() {
    return spec.getSettings()
  },
  revision: spec.clock.now,
  stripAttachment: (id, hash) => {
    const written = detach(spec.inner.log, id, hash)
    return written && { node: written[1].node!, revision: spec.commit(written).revision }
  },
  perform: spec.perform,
  write: spec.write,
  deliver: spec.deliver,
  stopSuspended: (runId) => {
    const saved = spec.store.checkpoints?.().find((c) => (runId === undefined ? true : c.runId === runId))
    if (!saved) return null
    const id = NodeId.make(saved.node)
    const turn = spec.inner.log.nodes.get(id)
    if (!turn || turn.status !== "suspended") return null
    if (spec.store.claimCheckpoint && !spec.store.claimCheckpoint(id, saved.runId, saved.generation)) return null
    const settled: ChatTurn = {
      ...turn,
      status: "stopped",
      steps: settleSteps(turn.steps, "the run was stopped"),
    }
    spec.commit(Log.replace(spec.inner.log, settled), { node: id, calls: [], checkpoint: null })
    return "halted"
  },
  patchSettings: spec.patchSettings,
  inherited: spec.inherited,
  timeline: () => {
    const grant = spec.store.grant()
    const resumable = spec.store.checkpoints?.().flatMap((saved) => {
      const turn = spec.inner.log.nodes.get(NodeId.make(saved.node))
      const checkpoint = saved.json as unknown as AgentCheckpoint
      const waiting = checkpoint.slots?.find(
        (slot): slot is Extract<AgentCheckpoint["slots"][number], { state: "awaiting_input" }> =>
          slot.state === "awaiting_input",
      )
      return turn?.status === "suspended" && waiting && Schema.is(ChatQuestion)(waiting.question)
        ? [{ node: turn.id, runId: RunId.make(saved.runId), ask: waiting.toolCallId, question: waiting.question }]
        : []
    })
    return {
      nodes: [...spec.inner.log.nodes.values()].sort((a, b) => a.id - b.id),
      head: spec.inner.log.head,
      next: spec.inner.log.next,
      revision: spec.clock.now(),
      settings: spec.getSettings(),
      inherited: spec.inherited(),
      ...(grant && { grant }),
      ...(resumable?.length && { resumable }),
    }
  },
  command: (raw) => {
    const decoded = decodeChatCommand(raw)
    checkRevision(spec.clock.now(), decoded.expectedRevision)
    const command = chatCommandAt(decoded, spec.inner.log.head)
    if (command.kind === "send" || command.kind === "retry" || command.kind === "edit") {
      const revision = spec.clock.now()
      let observer: OnExchange | undefined
      const plan = spec.prepare(command, (...args) => observer?.(...args))
      spec.prepared.set(command, (observe) => {
        checkRevision(spec.clock.now(), revision)
        observer = observe
        return plan
      })
    }
    return command
  },
  resume: (answer) => {
    const saved = spec.store.checkpoints?.().find((checkpoint) => checkpoint.runId === answer.runId)
    if (!saved) throw new Rejected({ message: `run ${answer.runId}: no suspended checkpoint` })
    const checkpoint = saved.json as unknown as AgentCheckpoint
    if (checkpoint.runId !== saved.runId || checkpoint.step < 0)
      throw new Rejected({ message: `run ${answer.runId}: invalid suspended checkpoint` })
    const waiting = checkpoint.slots.find(
      (slot): slot is Extract<AgentCheckpoint["slots"][number], { state: "awaiting_input" }> =>
        slot.state === "awaiting_input" && slot.toolCallId === answer.ask,
    )
    if (!waiting) throw new Rejected({ message: `run ${answer.runId}: no open question ${answer.ask}` })
    const { runId: _runId, ask: _ask, ...rawReply } = answer
    const reply = rawReply as ChatAnswer
    if (!acceptsAnswer(waiting.question as typeof ChatQuestion.Type, reply))
      throw new Rejected({ message: `run ${answer.runId}: answer does not fit question ${answer.ask}` })
    const normalized = { ...checkpoint, generation: saved.generation }
    const aligned: ChatCheckpoint = { ...saved, json: normalized as unknown as Schema.Json }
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
          }
        : { toolCallId: waiting.toolCallId, approve: true, answer: reply }
    const command: ResumeCommand = { kind: "resume", checkpoint: aligned, resolution }
    spec.resumed.add(command)
    return command as unknown as ChatCommand
  },
  adapter: {
    accepts: acceptsAnswer,
    signal: (signal, aborted) => ({ ...signal, aborted }),
    run: spec.perform,
    initial: () => spec.start,
    reduce: (view, event) => spec.fold(view, event),
    written: (command) => {
      const next = spec.inner.log.next
      const named = command.kind === "retry" ? command.node : undefined
      return () =>
        spec.resumed.has(command) ||
        spec.inner.log.next !== next ||
        (named !== undefined && spec.inner.log.nodes.get(named)?.status === "pending")
    },
    fault: (_view, at, cause) => ({ kind: "error", ...chatFailure(cause), at }),
  },
})
