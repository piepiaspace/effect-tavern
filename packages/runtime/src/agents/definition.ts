// The portable half of a role. Keep it safe to decode in a card or a browser, without a model or a host.
import { EffortLevel } from "@effect-tavern/provider/src/effort.ts"
import { Schema } from "effect"
import { ExternalMcpId, HatId, Pair } from "../ids.ts"

const key = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1))
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const optional = Schema.optionalKey
export const KnowledgeMode = Schema.Literals(["always", "on-demand", "off"])
export type KnowledgeMode = typeof KnowledgeMode.Type

/** What one work runs on and is told. Nothing hands a work a setting it has not got: a work without `model` has none to
 *  run on, and one without `hat` wears none. */
export const WorkDelta = Schema.Struct({
  model: optional(Pair),
  effort: optional(EffortLevel),
  hat: optional(HatId),
  userAdditions: optional(Schema.String),
})
export type WorkDelta = typeof WorkDelta.Type

/** What the player set on a role: each work's own settings, and what the role as a whole may read and use. */
export const AgentDelta = Schema.Struct({
  works: optional(Schema.Record(key, WorkDelta)),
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
})
export type AgentDelta = typeof AgentDelta.Type
export type AgentDeltas = Readonly<Record<string, AgentDelta>>

const features = Schema.Array(Schema.Literals(["tools", "structured", "prefill", "reasoningBack"]))
const costs = Schema.Literals(["quality", "balanced", "economy"])
/** What a role is told, in the order it is told it. An `input` names material the work's own compiler supplies
 *  (request.ts, author.ts, chat-title.ts); a name that compiler does not know is refused. `text` is what an input says
 *  before a request supplies it, `withTools` the same when the work can look things up. */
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
  Schema.Struct({
    kind: Schema.Literal("hat"),
    slot: Schema.Literals(["lead", "head", "turn", "tail", "review.head"]),
  }),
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

/** With `exploration` and a capability to explore with, the work runs as a loop of at most that many requests. */
const exploration = optional(Schema.Struct({ maxSteps: positive }))
/** How the work ends. The shape of a JSON answer is always the question's own (a theater's schema, a stage's output). */
const Completion = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("prose"),
    exploration,
    /** Prose cut off by the output limit goes on from where it stopped, on a connection that takes a prefill. */
    continuation: optional(Schema.Struct({ attempts: positive })),
  }),
  Schema.Struct({ kind: Schema.Literal("json"), exploration }),
  Schema.Struct({ kind: Schema.Literal("text"), tools: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("decision") }),
])
export type Completion = typeof Completion.Type

export const WorkContract = Schema.Struct({
  prompt: Schema.Struct({ parts: Schema.Array(PromptPart) }),
  packs: Schema.Array(key),
  completion: Completion,
  cadence: Schema.Literals(["oneshot", "burst", "session"]),
  /** What the work may spend, in one request or across its loop. Nothing is added to what a role leaves out. */
  budget: Schema.Struct({
    activeMs: optional(positive),
    outputTokens: optional(positive),
    identicalToolSteps: optional(positive),
  }),
  /** What the work asks of its model: what it cannot run without, what helps it, and what it is worth. */
  demands: optional(Schema.Struct({ needs: optional(features), prefers: optional(features), cost: optional(costs) })),
})
export type WorkContract = typeof WorkContract.Type

export const AgentDefinition = Schema.Struct({
  id: key,
  name: key,
  description: Schema.String,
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
