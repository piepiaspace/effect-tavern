import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { applyZoneBounds, uncompileCache } from "@effect-tavern/provider/src/cache.ts"
import type { Message } from "@effect-tavern/provider/src/call.ts"
import { resolveEffort } from "@effect-tavern/provider/src/effort.ts"
import {
  chatSamplingDefaults,
  checkProtocolCompatibility,
  ProtocolConflict,
} from "@effect-tavern/provider/src/protocol.ts"
import type { ChatInput, ChatSettings, ChatTurn } from "./chat.ts"
import { effectiveChatSettings } from "./chat.ts"
import type { ChatCheckpoint, ChatStore } from "./chat-store.ts"
import { wireToolName } from "./catalog/op.ts"
import { chatInstructions, prepareAuthor } from "./chat-instructions.ts"
import type { ChatCommand } from "./chat-protocol.ts"
import { chatRequest } from "./chat-request.ts"
import { chatCallOptions, runSnapshot, type ChatModels } from "./chat-run-settings.ts"
import { filled } from "./prompt-input.ts"
import { hatProtocol } from "./hat-messages.ts"
import { resolveWork } from "./agents/resolve.ts"
import { chatAuthor, chatOps, chatToolNames, type ChatCatalog } from "./chat-tools.ts"
import type { AgentCheckpoint, AgentResolution } from "./agent-core/index.ts"
import type { Hat } from "./fragment.ts"
import type { Layer } from "./layer.ts"
import { NodeId, ObjectId, RunId, type PackId } from "./ids.ts"
import * as Log from "./log.ts"
import { Rejected } from "./rejected.ts"
import { externalizeInput } from "./attachment-cas.ts"
import { chatAgentToolSurfaceFingerprint } from "./chat-agent-tools.ts"
import { ASK_USER } from "./chat-ask.ts"

export type PublicRunCommand = Extract<ChatCommand, { kind: "send" | "retry" | "edit" }>
export type ResumeCommand = {
  readonly kind: "resume"
  readonly checkpoint: ChatCheckpoint
  readonly resolution: AgentResolution
}
export type RunCommand = PublicRunCommand | ResumeCommand
type PlanDeps = {
  readonly store: ChatStore
  readonly models: ChatModels
  readonly hatOf: (id: string) => Hat | undefined
  readonly packOf: (id: PackId) => Layer | undefined
  readonly catalog?: ChatCatalog
  readonly get: (id: NodeId) => ChatTurn
  readonly log: () => Log.Log<ChatTurn>
  readonly settings: () => ChatSettings
  readonly again: (turn: ChatTurn) => boolean
}

export const prepareChat = (deps: PlanDeps, command: PublicRunCommand, onExchange: OnExchange) => {
  const { store, models, hatOf, packOf, catalog, get, log, again } = deps
  const base = command.kind === "send" ? undefined : get(command.node)
  const parent = base
    ? base.parent
    : command.kind === "send" && command.parent !== undefined
      ? command.parent
      : log().head
  const input: ChatInput = command.kind === "retry" ? base!.input : (command as { input: ChatInput }).input
  if (!filled(input)) throw new Rejected({ message: "a turn needs a line" })
  if (parent !== null && (get(parent).status === "pending" || get(parent).status === "suspended"))
    throw new Rejected({ message: `node ${parent}: its own turn is still running` })
  const activeSettings = effectiveChatSettings(deps.settings())
  const author = activeSettings.mode === "agent" ? chatAuthor(catalog) : undefined
  const own = author && resolveWork(author, "chat")
  const { pair, model, sessionId } = models.resolve(activeSettings.model ?? own?.settings.model, onExchange, own)
  const invocation = author && prepareAuthor(author, model)
  const hat = activeSettings.hat ? hatOf(activeSettings.hat) : undefined
  if (activeSettings.hat && !hat) throw new Rejected({ message: `no hat ${activeSettings.hat}` })
  const pack = activeSettings.pack ? packOf(activeSettings.pack) : undefined
  if (activeSettings.pack && !pack) throw new Rejected({ message: `no pack ${activeSettings.pack}` })
  const grant = activeSettings.mode === "agent" ? store.grant() : undefined
  const ops = invocation?.capabilities.has("catalog") ? chatOps(catalog, activeSettings, grant) : []
  const foreign = invocation?.capabilities.has("external") ? (catalog?.external?.offer() ?? []) : []
  const names = chatToolNames(ops, foreign, invocation?.capabilities.has("ask"))
  const defaults =
    activeSettings.mode === "agent"
      ? undefined
      : chatSamplingDefaults(model.format, resolveEffort(model, activeSettings.effort), model.chatSampling)
  const settings = {
    ...activeSettings,
    ...(invocation?.effort && { effort: invocation.effort }),
    ...(defaults && { sampling: { ...defaults, ...activeSettings.sampling } }),
  }
  const conflicts = checkProtocolCompatibility(model, hatProtocol(hat), names, {
    effort: settings.effort,
    sampling: settings.sampling,
  })
  if (conflicts.length) throw new ProtocolConflict({ conflicts })
  const blobs = new Map<ObjectId, string>()
  const { resolved, stored } = externalizeInput(input, blobs, store.readBlobs)
  const toolSurfaceFingerprint =
    settings.mode === "agent" ? chatAgentToolSurfaceFingerprint(ops, foreign, names.includes(ASK_USER)) : undefined
  const run = runSnapshot(
    settings,
    own ? own.settings.userAdditions : settings.systemPrompt,
    pair,
    model,
    hat,
    names,
    blobs,
    toolSurfaceFingerprint,
    [...new Set(foreign.map((tool) => tool.server.id))],
  )
  const request = chatRequest({
    path: Log.chain(log(), parent),
    run,
    input: resolved,
    systemPrompt: invocation ? chatInstructions(!!grant, invocation.layout) : settings.systemPrompt,
    hat,
    pack,
    format: model.format,
    reasoningBack: model.reasoningBack,
    ceiling: settings.window?.ceiling ?? null,
    readBodies: store.readBlobs,
  })
  const inPlace = command.kind === "retry" && again(base!)
  const sibling = inPlace ? base!.sibling : base && (command.kind === "edit" ? "edit" : "retry")
  const node: ChatTurn = {
    id: inPlace ? base!.id : log().next,
    parent,
    input: stored,
    status: "pending",
    ...(sibling && { sibling }),
    run: request.thinkingPrefix ? { ...run, thinkingPrefix: request.thinkingPrefix } : run,
    steps: [],
  }
  return {
    node,
    inPlace,
    invocation,
    model,
    ops,
    foreign,
    grant,
    request,
    options: chatCallOptions(settings, hat),
    blobs,
    ...(sessionId && { sessionId }),
  }
}

export const restoreChat = (deps: PlanDeps, command: ResumeCommand, onExchange: OnExchange) => {
  let checkpoint = command.checkpoint.json as unknown as AgentCheckpoint
  const node = deps.get(NodeId.make(command.checkpoint.node))
  const run = node.run
  if (node.status !== "suspended" || run?.mode !== "agent")
    throw new Rejected({ message: `node ${node.id}: no suspended Agent run` })
  if (checkpoint.runId !== command.checkpoint.runId || checkpoint.generation !== command.checkpoint.generation)
    throw new Rejected({ message: `node ${node.id}: checkpoint changed while resuming` })
  const calls = deps.store.callsForNode?.(node.id) ?? []
  const last = calls.at(-1)
  const window = calls.find((call) => call.step === 0)?.window
  if (!last || last.step !== checkpoint.step || !window)
    throw new Rejected({ message: `node ${node.id}: the suspended request is not in its call trace` })
  if (!Array.isArray(checkpoint.messagesBeforeSealedResponse) || !Array.isArray(checkpoint.sealedAssistantResponse)) {
    if (!Array.isArray(last.out))
      throw new Rejected({ message: `node ${node.id}: the suspended response is not in its call trace` })
    checkpoint = {
      ...checkpoint,
      messagesBeforeSealedResponse: applyZoneBounds(uncompileCache(last.msgs), checkpoint.zoneBounds),
      sealedAssistantResponse: last.out as Message[],
    }
  }
  const pair = { provider: run.provider, model: run.model }
  const { model, sessionId } = deps.models.resolve(pair, onExchange)
  // The rest of the turn runs as its first half did, whatever the role or the conversation is set to by now.
  const settings: ChatSettings = {
    mode: "agent",
    model: pair,
    ...(run.effort && { effort: run.effort }),
    ...(run.sampling && { sampling: run.sampling }),
    window: { ceiling: run.windowCeiling },
  }
  const grant = deps.store.grant()
  const ops = chatOps(deps.catalog, settings, grant).filter((op) => run.activeTools?.includes(wireToolName(op.name)))
  // The saved tool surface fixes the prompt and schema. A live grant can revoke execution but cannot add tools.
  const foreign = deps.catalog?.external?.restore?.(run.externalMcp ?? [], run.activeTools ?? []) ?? []
  const invocation = prepareAuthor(chatAuthor(deps.catalog), model)
  const toolSurfaceFingerprint = chatAgentToolSurfaceFingerprint(ops, foreign, !!run.activeTools?.includes(ASK_USER))
  if (!run.toolSurfaceFingerprint || toolSurfaceFingerprint !== run.toolSurfaceFingerprint)
    throw new Rejected({
      message: `node ${node.id}: the Agent tool schema or implementation version changed while suspended`,
    })
  return {
    node: { ...node, status: "pending" as const },
    inPlace: true,
    invocation,
    model,
    ops,
    foreign,
    grant,
    request: { messages: last.msgs, traces: last.trace, window },
    options: chatCallOptions(settings, undefined),
    blobs: new Map<ObjectId, string>(),
    ...(sessionId && { sessionId }),
    resume: { checkpoint, resolution: command.resolution },
    runId: RunId.make(checkpoint.runId),
  }
}
