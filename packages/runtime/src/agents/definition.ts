// The portable half of a role. Keep it safe to decode in a card or a browser, without a model or a host.
import { Schema } from "effect"
import { ExternalMcpId, HatId, ModelId, ProviderId } from "../ids.ts"

const key = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1))
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const optional = Schema.optionalKey
const Permission = Schema.Literals(["readonly", "workspace", "admin"])
export type Permission = typeof Permission.Type
export const KnowledgeMode = Schema.Literals(["always", "on-demand", "off"])
export type KnowledgeMode = typeof KnowledgeMode.Type

export const AgentDelta = Schema.Struct({
  model: optional(Schema.Struct({ provider: ProviderId, model: ModelId })),
  hat: optional(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("none") }),
      Schema.Struct({ kind: Schema.Literal("use"), id: HatId }),
    ]),
  ),
  effort: optional(Schema.Literals(["off", "low", "medium", "high", "max"])),
  permission: optional(Permission),
  packs: optional(Schema.Record(key, Schema.Boolean)),
  knowledge: optional(Schema.Record(key, KnowledgeMode)),
  externalMcp: optional(
    Schema.Array(
      Schema.Struct({
        serverId: ExternalMcpId,
        tools: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
      }),
    ),
  ),
  userAdditions: optional(Schema.String),
})
export type AgentDelta = typeof AgentDelta.Type
export type AgentDeltas = Readonly<Record<string, AgentDelta>>

const features = Schema.Array(Schema.Literals(["tools", "structured", "prefill", "reasoningBack"]))
const costs = Schema.Literals(["quality", "balanced", "economy"])
const PromptPart = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("literal"),
    text: Schema.String,
    role: Schema.Literal("system"),
    zone: Schema.Literal("static"),
  }),
  Schema.Struct({
    kind: Schema.Literal("input"),
    slot: key,
    text: optional(Schema.String),
    withTools: optional(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("hat"), slot: Schema.Literals(["lead", "head", "tail", "review.head"]) }),
  Schema.Struct({ kind: Schema.Literals(["knowledge", "additions", "delivery"]) }),
])
export type PromptPart = typeof PromptPart.Type

export const CapabilityPack = Schema.Literals([
  "lore",
  "history",
  "notes",
  "state",
  "validate",
  "sandbox",
  "decide",
  "catalog",
  "external",
  "ask",
])
export type CapabilityPack = typeof CapabilityPack.Type
const Pack = Schema.Struct({
  id: key,
  label: key,
  enabled: Schema.Literals(["required", "default", "optional"]),
  capabilities: Schema.Array(Schema.Struct({ kind: CapabilityPack })),
})
export type Pack = typeof Pack.Type

const Completion = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prose"),
    delivery: Schema.Struct({
      default: Schema.Literal("hat"),
      withProbes: Schema.Literal("field"),
      maxSteps: positive,
    }),
    continuation: optional(Schema.Struct({ prefill: Schema.Boolean, attempts: positive })),
  }),
  Schema.Struct({
    kind: Schema.Literal("json"),
    schema: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("question") }),
      Schema.Struct({ kind: Schema.Literal("inline"), schema: Schema.Record(Schema.String, Schema.Json) }),
    ]),
    exploration: optional(Schema.Struct({ maxSteps: positive })),
  }),
  Schema.Struct({ kind: Schema.Literal("text"), tools: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("decision"), unsettled: Schema.Literal("omit") }),
])
export type Completion = typeof Completion.Type

export const WorkContract = Schema.Struct({
  prompt: Schema.Struct({ parts: Schema.Array(PromptPart) }),
  packs: Schema.Array(key),
  completion: Completion,
  cadence: Schema.Literals(["oneshot", "burst", "session"]),
  budget: Schema.Struct({
    activeMs: optional(positive),
    inputTokens: optional(positive),
    outputTokens: optional(positive),
    identicalToolSteps: optional(positive),
  }),
  demands: optional(Schema.Struct({ needs: optional(features), prefers: optional(features), cost: optional(costs) })),
})
export type WorkContract = typeof WorkContract.Type

export const AgentDefinition = Schema.Struct({
  id: key,
  name: key,
  description: Schema.String,
  follows: optional(key),
  model: Schema.Struct({ needs: features, prefers: features, cost: costs }),
  permission: Permission,
  capabilities: Schema.Array(Pack),
  knowledge: Schema.Array(Schema.Struct({ id: key, defaultMode: KnowledgeMode })),
  works: Schema.Record(key, WorkContract),
}).check(
  Schema.makeFilter((definition) => {
    const packs = new Set(definition.capabilities.map((pack) => pack.id))
    if (packs.size !== definition.capabilities.length) return "Duplicate capability pack"
    if (new Set(definition.knowledge.map((page) => page.id)).size !== definition.knowledge.length)
      return "Duplicate knowledge page"
    if (!Object.keys(definition.works).length) return "A role must declare work"
    for (const work of Object.values(definition.works))
      for (const id of work.packs) if (!packs.has(id)) return "Unknown capability pack " + id
    return true
  }),
)
export type AgentDefinition = typeof AgentDefinition.Type
