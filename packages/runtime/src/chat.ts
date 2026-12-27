// Free chat (#352): a conversation the tavern runs for itself, with no card under it. It lives in the same
// story -> node -> call store as a story and shares its log tree, but its node is a `ChatTurn`, never an RP `Turn`:
// ordered steps of text, reasoning and tool calls, and the run settings frozen when the request left. `ChatSettings` is
// what the conversation's panel edits now; `ChatRunSnapshot` is what one turn actually ran with, so two siblings under
// one parent show the two requests that made them. A sampling knob nobody touched is absent, never a default.
// Browser-safe: the client reads these schemas without the AI SDK.
import { ChatSamplingDefaults } from "@effect-tavern/provider/src/sampling.ts"
import { attachmentHashes, PromptInput } from "./prompt-input.ts"
import { Schema } from "effect"
import { ExternalMcpId, HatId, ModelId, NodeId, ObjectId, PackId, ProviderId, StoryId } from "./ids.ts"
import { WindowSetting } from "./budget.ts"
import { Fault, Usage, traceUsage } from "@effect-tavern/provider/src/fault.ts"
import { IncidentEvidence } from "./catalog/evidence.ts"

export const EffortLevel = Schema.Literals(["off", "low", "medium", "high", "max"])
export type EffortLevel = typeof EffortLevel.Type

export const ChatModelPair = Schema.Struct({
  provider: ProviderId,
  model: ModelId,
})
export type ChatModelPair = typeof ChatModelPair.Type

/** 显式采样覆盖：未调整的旋钮必须保持 undefined（JSON 省略），绝不塞 0.7/1.0 默认值。 */
export const ChatSampling = Schema.Struct({
  ...ChatSamplingDefaults.fields,
  maxOutputTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  stopSequences: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type ChatSampling = typeof ChatSampling.Type

/** 宿主持有的排障事件单授权与冻结现场（M2）：绝不放入用户/Agent 可 PATCH 的 ChatSettings（防伪造 conversationId 越权读其他故事），
 *  且在点击「在自由对话中分析」建局瞬间即固化失败调用 seq 与脱敏 requestShape 快照，不受后续重试或 sqlite-calls 200 节点淘汰影响。 */
export const ChatIncidentGrant = Schema.Struct({
  /** 失败调用所在的会话种类；缺省即 `"story"`（早于自由对话排障的存量授权均无此键，故无需迁移）。 */
  source: Schema.optionalKey(Schema.Literals(["story", "chat"])),
  conversationId: StoryId,
  nodeId: NodeId,
  callSeq: Schema.optionalKey(Schema.Int),
  phase: Schema.optionalKey(Schema.String),
  boundAt: Schema.Int,
  /** 建局瞬间拍下的脱敏失败骨架（requestShape + 上游错误 + 当时路由/Hat 摘要；catalog/incident.ts `freezeIncident`）。 */
  frozenEvidence: IncidentEvidence,
})
export type ChatIncidentGrant = typeof ChatIncidentGrant.Type

export const ChatMode = Schema.Literals(["playground", "agent"])
export type ChatMode = typeof ChatMode.Type

/** 持久化在 story.chat 列上的会话当前可编辑 Run Settings（默认全空 `{}` 即裸主模型直通）。 */
export const ChatSettings = Schema.Struct({
  mode: Schema.optionalKey(ChatMode),
  /** 缺省或 null 表示跟随全局主模型（routing.default）；指定则单会话覆盖。 */
  model: Schema.optionalKey(Schema.NullOr(ChatModelPair)),
  /** Playground instructions and writing pack. */
  systemPrompt: Schema.optionalKey(Schema.String),
  pack: Schema.optionalKey(PackId),
  /** Instructions appended to Agent's built-in prompt. Writes normally ask the player first. */
  agentPrompt: Schema.optionalKey(Schema.String),
  externalMcp: Schema.optionalKey(Schema.Array(ExternalMcpId)),
  autoApply: Schema.optionalKey(Schema.Boolean),
  effort: Schema.optionalKey(EffortLevel),
  sampling: Schema.optionalKey(ChatSampling),
  /** 默认关闭（缺省/null 即不挂载任何全局 RP Hat）；仅在用户显式选择某顶 Hat 测试时挂载。 */
  hat: Schema.optionalKey(Schema.NullOr(HatId)),
  /** 可选：用户主动为该会话设定的近期原文 token 软上限；默认缺省（不裁切完整历史）。 */
  window: Schema.optionalKey(WindowSetting),
})
export type ChatSettings = typeof ChatSettings.Type

/** Keep both modes' preferences on disk. Only the active mode can contribute to the next request. */
export const effectiveChatSettings = (s: ChatSettings): ChatSettings => {
  if (s.mode === "agent") {
    const { hat: _hat, pack: _pack, systemPrompt: _prompt, sampling, ...active } = s
    const { stopSequences: _stop, ...shared } = sampling ?? {}
    return Object.keys(shared).length ? { ...active, sampling: shared } : active
  }
  const { agentPrompt: _prompt, autoApply: _apply, externalMcp: _external, ...active } = s
  return active
}

/** A change to a conversation's settings, a setting at a time (server sqlite-chats.ts): a key absent stays as it is, a
 *  key with a value replaces that setting whole (`sampling` and `window` included, as the panel shows them), a key set
 *  to null takes the setting off, back to the default it stands for (`model` and `hat` read the same either way).
 *  Each value is checked as its setting, so whatever a patch leaves is a `ChatSettings`; `mode` is fixed at creation
 *  and the incident grant is no setting, so no patch reaches either. */
export const ChatSettingsPatch = Schema.Struct({
  model: Schema.optionalKey(Schema.NullOr(ChatModelPair)),
  systemPrompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  effort: Schema.optionalKey(Schema.NullOr(EffortLevel)),
  sampling: Schema.optionalKey(Schema.NullOr(ChatSampling)),
  hat: Schema.optionalKey(Schema.NullOr(HatId)),
  window: Schema.optionalKey(Schema.NullOr(WindowSetting)),
  pack: Schema.optionalKey(Schema.NullOr(PackId)),
  agentPrompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  externalMcp: Schema.optionalKey(Schema.NullOr(Schema.Array(ExternalMcpId))),
  autoApply: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
})
export type ChatSettingsPatch = typeof ChatSettingsPatch.Type
/** The settings a patch names, in a fixed order. */
export const CHAT_SETTING_KEYS = [
  "model",
  "systemPrompt",
  "effort",
  "sampling",
  "hat",
  "window",
  "pack",
  "agentPrompt",
  "autoApply",
  "externalMcp",
] as const satisfies readonly (keyof ChatSettings & keyof ChatSettingsPatch)[]

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
/** Settings in their one stored shape: nothing that means "inherit" or "unsent" is kept (a null pair or hat, a blank
 *  prompt, empty sampling, no ceiling), so `{}` is the Playground default and equal settings are
 *  equal JSON. Each setting is read alone, so a patch normalizes key by key (`normalizeChatSettingsPatch`). */
export const normalizeChatSettings = (s: ChatSettings): ChatSettings => {
  const out: Mutable<ChatSettings> = {}
  if (s.model) out.model = s.model
  if (s.systemPrompt?.trim()) out.systemPrompt = s.systemPrompt
  if (s.effort !== undefined) out.effort = s.effort
  const sampling: Mutable<ChatSampling> = Object.fromEntries(
    Object.entries(s.sampling ?? {}).filter(([, v]) => v !== undefined),
  )
  if (sampling.stopSequences && !sampling.stopSequences.length) delete sampling.stopSequences
  if (Object.keys(sampling).length) out.sampling = sampling
  if (s.hat) out.hat = s.hat
  if (s.window && s.window.ceiling !== null) out.window = s.window
  if (s.mode === "agent") out.mode = s.mode
  if (s.pack) out.pack = s.pack
  if (s.agentPrompt?.trim()) out.agentPrompt = s.agentPrompt
  if (s.externalMcp?.length) out.externalMcp = [...new Set(s.externalMcp)]
  if (s.autoApply) out.autoApply = true
  return out
}

/** A patch in the stored shape: a value that normalizes to nothing (a blank prompt, an empty list) takes its setting
 *  off, as null does. What every store applies, so the server's SQL and a session in memory leave the same settings. */
export const normalizeChatSettingsPatch = (patch: ChatSettingsPatch): ChatSettingsPatch => {
  const out: Record<string, unknown> = {}
  for (const key of CHAT_SETTING_KEYS) {
    const value = patch[key]
    if (value === undefined) continue
    out[key] = value === null ? null : (normalizeChatSettings({ [key]: value })[key] ?? null)
  }
  return out
}

/** Persistable settings for a fixed-mode conversation: normalized with inactive-mode keys stripped. */
export const storedChatSettings = (s: ChatSettings): ChatSettings => normalizeChatSettings(effectiveChatSettings(s))

/** Drop patch keys that cannot take effect under the conversation's fixed mode. */
export const filterChatSettingsPatch = (mode: ChatMode | undefined, patch: ChatSettingsPatch): ChatSettingsPatch => {
  if (mode === "agent") {
    const { hat: _hat, pack: _pack, systemPrompt: _prompt, sampling, ...rest } = patch
    if (!sampling) return sampling === null ? { ...rest, sampling: null } : rest
    const { stopSequences: _stop, ...shared } = sampling
    return { ...rest, sampling: Object.keys(shared).length ? shared : null }
  }
  const { agentPrompt: _prompt, autoApply: _apply, externalMcp: _external, ...rest } = patch
  return rest
}

/** The settings after a patch, normalized (inactive-mode keys stripped for persisted conversations). */
export const applyChatSettingsPatch = (s: ChatSettings, patch: ChatSettingsPatch): ChatSettings => {
  const next: Record<string, unknown> = { ...s }
  for (const [key, value] of Object.entries(normalizeChatSettingsPatch(filterChatSettingsPatch(s.mode, patch))))
    if (value === null) delete next[key]
    else next[key] = value
  return storedChatSettings(next)
}

/** 冻结在每个新生成 ChatTurn 节点上的【解析后实际生效】运行配置快照，支撑同父节点改参分叉 A/B 实验。
 *  注：v35 迁移来的旧历史节点允许缺省 `run`（UI 如实显示历史运行配置未记录，绝不伪造回填）。 */
export const ChatRunSnapshot = Schema.Struct({
  externalMcp: Schema.optionalKey(Schema.Array(ExternalMcpId)),
  autoApply: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(ChatMode),
  pack: Schema.optionalKey(PackId),
  provider: ProviderId,
  model: ModelId,
  /** Wire format used to produce this turn's assistant history. Absent on snapshots written before this field. */
  format: Schema.optionalKey(Schema.Literals(["anthropic", "openai-compatible", "gemini"])),
  /** 仅当会话显式挂载了 Hat 时记录。 */
  hat: Schema.optionalKey(HatId),
  hasSystemPrompt: Schema.Boolean,
  /** <= 4 KiB 直接内联以便分支气泡直接对比；超长则写入 blob CAS 并登记 tool_ref。 */
  systemPromptPreview: Schema.optionalKey(Schema.String),
  systemPromptHash: Schema.optionalKey(ObjectId),
  /** 经 effectiveOptions(connection, chatSettings) 解析后的实际生效 effort 与输出上限。 */
  effort: Schema.optionalKey(EffortLevel),
  sampling: Schema.optionalKey(ChatSampling),
  windowCeiling: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  activeTools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Hash of the suspended Agent's tool schemas and explicit adapter implementation version. */
  toolSurfaceFingerprint: Schema.optionalKey(ObjectId),
  /** Prefix under which signed reasoning may be replayed. Absent on connections that omit it. */
  thinkingPrefix: Schema.optionalKey(ObjectId),
})
export type ChatRunSnapshot = typeof ChatRunSnapshot.Type

export const INLINE_TOOL_RESULT_BYTES = 16 * 1024 // 16 KiB UTF-8 内联阈值
export const EXCERPT_HEAD_CHARS = 1_500
export const EXCERPT_TAIL_CHARS = 1_000

export const ProviderOptionsRecord = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json))

export const ChatTextPart = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("reasoning"),
    text: Schema.String,
    /** 与 fragment.ts `Part` 100% 同构，完整保留 Anthropic signature / Gemini thoughtSignature / OpenAI 加密推理元数据。 */
    providerOptions: Schema.optionalKey(ProviderOptionsRecord),
    ms: Schema.optionalKey(Schema.Finite),
  }),
])
export type ChatTextPart = typeof ChatTextPart.Type

/** 工具输出载荷：持久化边界统一收紧为 `Schema.Json` 保证跨 SQLite / SSE / CAS / MCP 可序列化；
 *  超过 16 KiB 自动将完整 UTF-8 正文写入 SQLite `blob` 表并登记 `tool_ref`，节点内只留头尾节选信封。 */
export const ToolOutputPayload = Schema.Union([
  Schema.Struct({
    storage: Schema.Literal("inline"),
    value: Schema.Json,
  }),
  Schema.Struct({
    storage: Schema.Literal("blob"),
    hash: ObjectId,
    byteLength: Schema.Int.check(Schema.isGreaterThan(0)),
    totalLines: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    head: Schema.String,
    tail: Schema.String,
    summary: Schema.optionalKey(Schema.String),
  }),
])
export type ToolOutputPayload = typeof ToolOutputPayload.Type

export const ChatToolCallStatus = Schema.Literals(["completed", "failed", "denied", "aborted"])
export const ChatStoredToolCallStatus = Schema.Union([
  ChatToolCallStatus,
  Schema.Literals(["called", "awaiting_input"]),
])

export const ChatToolCallFact = Schema.Struct({
  toolCallId: Schema.String,
  name: Schema.String,
  input: Schema.Json,
  status: ChatStoredToolCallStatus,
  output: Schema.optionalKey(ToolOutputPayload),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.String, message: Schema.String })),
  /** 若该工具产生了可一键撤销的资产/配置修改回执（M3），绑定回执 ID 以便在对话流直接渲染 Diff 与「撤销」按钮。 */
  receiptId: Schema.optionalKey(Schema.String),
  draftId: Schema.optionalKey(Schema.String),
  ms: Schema.optionalKey(Schema.Finite),
  waitMs: Schema.optionalKey(Schema.Finite),
})
export type ChatToolCallFact = typeof ChatToolCallFact.Type

/** 单步内的有序异构分片：严格保留 `思考 -> 文本 -> 工具 A -> 文本 -> 工具 B` 的真实交错顺序！ */
export const ChatStepPart = Schema.Union([
  ChatTextPart,
  Schema.Struct({
    type: Schema.Literal("tool-call"),
    call: ChatToolCallFact,
  }),
])
export type ChatStepPart = typeof ChatStepPart.Type

export const ChatInput = PromptInput
export type ChatInput = typeof ChatInput.Type

export const ChatStepInput = Schema.Struct({
  mode: Schema.Literals(["steer", "followUp"]),
  input: ChatInput,
})
export type ChatStepInput = typeof ChatStepInput.Type

export const ChatStepFact = Schema.Struct({
  inputs: Schema.optionalKey(Schema.Array(ChatStepInput)),
  parts: Schema.Array(ChatStepPart),
})
export type ChatStepFact = typeof ChatStepFact.Type

/** 包含 `truncated`（上游输出长度/过滤截断但保留已生成部分），兼顾实时运行与旧 RP 节点无损迁移。 */
export const ChatTurnStatus = Schema.Literals([
  "pending",
  "suspended",
  "generated",
  "supplied",
  "stopped",
  "failed",
  "truncated",
])
export type ChatTurnStatus = typeof ChatTurnStatus.Type

/** 自由对话日志树节点（满足 log.ts 的 `Noded` 约束：`{ id: NodeId; parent: NodeId | null }`）。 */
export const ChatTurn = Schema.Struct({
  id: NodeId,
  parent: Schema.NullOr(NodeId),
  input: ChatInput,
  status: ChatTurnStatus,
  /** 玩家手动编辑回复或重试分叉标记，与阅读器既有分支切换控件同构。 */
  sibling: Schema.optionalKey(Schema.Literals(["retry", "edit"])),
  /** 当轮实际发包使用的参数快照（手改 `supplied` 节点与 v35 历史迁移节点可缺省）。 */
  run: Schema.optionalKey(ChatRunSnapshot),
  /** 有序执行步：M1 纯对话即单元素 `[{ parts: [...] }]`；M2 开启工具后自然扩展多步，零迁移成本！ */
  steps: Schema.Array(ChatStepFact),
  /** `steps` is only on turns kept from when a run had a limit of steps: a run has none now. */
  truncation: Schema.optionalKey(
    Schema.Literals(["output_tokens", "step_input_tokens", "total_input_tokens", "steps", "content-filter", "timeout"]),
  ),
  /** Time and usage of all model requests, retained even after their call records expire. */
  stats: Schema.optionalKey(
    Schema.Struct({
      steps: Schema.Int,
      ms: Schema.Finite,
      usage: Usage,
      lastStepInputTokens: Schema.optionalKey(Schema.Number),
      waitMs: Schema.optionalKey(Schema.Finite),
    }),
  ),
  /** The upstream failure (masked, no stack). */
  fault: Schema.optionalKey(Fault),
})
export type ChatTurn = typeof ChatTurn.Type

/** Sum model time only, so waiting on a tool or player approval never counts as generation time. */
export const chatStats = (calls: readonly { readonly ms: number; readonly usage: Usage }[]) => ({
  steps: calls.length,
  ms: calls.reduce((sum, c) => sum + c.ms, 0),
  usage: traceUsage(calls),
  ...(calls.length && { lastStepInputTokens: calls.at(-1)!.usage.input }),
})

/** 提取节点全部可见文本（供列表预览与 `sqlite-search.ts` `node_text.prose` 全文索引提取）。 One text part is one passage
 *  (a step's streamed text is already one part): two parts stand a tool call or a step apart, so they join as paragraphs. */
export const chatTurnProse = (turn: {
  readonly steps: readonly { readonly parts: readonly (ChatTextPart | { readonly type: "tool-call" })[] }[]
}): string =>
  turn.steps
    .flatMap((s) => s.parts)
    .filter((p): p is Extract<ChatTextPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join("\n\n")

/** Whether a turn holds anything the model or the player wrote. */
export const chatTurnWrote = (turn: Pick<ChatTurn, "steps">): boolean =>
  !!chatTurnProse(turn).trim() || turn.steps.some((s) => s.parts.some((p) => p.type === "tool-call"))

/** All attachment hashes referenced by a chat turn's opening input and any admitted runtime steer/followUp inputs. */
export const chatTurnAttachmentHashes = (turn: Pick<ChatTurn, "input" | "steps">): ObjectId[] => [
  ...attachmentHashes(turn.input),
  ...turn.steps.flatMap((step) => (step.inputs ?? []).flatMap((item) => attachmentHashes(item.input))),
]

/** The hashes a turn names for its large tool outputs and its long system prompt (the server's `tool_ref`). */
export const chatTurnBlobHashes = (turn: Pick<ChatTurn, "steps" | "run">): ObjectId[] => {
  const out: ObjectId[] = []
  if (turn.run?.systemPromptHash) out.push(turn.run.systemPromptHash)
  for (const step of turn.steps) {
    for (const part of step.parts) {
      if (part.type === "tool-call" && part.call.output?.storage === "blob") out.push(part.call.output.hash)
    }
  }
  return out
}
