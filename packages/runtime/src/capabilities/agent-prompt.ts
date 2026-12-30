// A role's work asked for alone, outside any story and any workshop: which role it is (one known by its id, or one the
// call brought), the settings and the Hat it runs under, what it may look things up in, and the document it reads. The
// caller words the material of each slot itself, so nothing is wrapped or added: the role's own parts say where each
// goes. What runs it is agent.ts; `prompt.agent` compiles the same document with no model.
import { compileCache } from "@effect-tavern/provider/src/cache.ts"
import type { Message, Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Schema } from "effect"
import {
  AgentDefinition,
  AgentDelta,
  agentIdOf,
  isCompanion,
  openHandle,
  overlayDelta,
  resolveAgents,
  resolveWork,
  type CapabilityPack,
  type InstructionProjection,
  type InvocationGrants,
  type PreparedInvocation,
  type Question,
  type ResolvedAgent,
} from "../agents/index.ts"
import { HOUSE_AGENTS } from "../agents/companions.ts"
import type { DocPage } from "../catalog/docs.ts"
import { defineOp, type Surface } from "../catalog/op.ts"
import type { DocumentMessage } from "../document-builder.ts"
import { Hat, normalizeHatDelivery } from "../fragment.ts"
import { Names } from "../names.ts"
import { nameOf } from "../pipeline/calls.ts"
import { ExecutionMode } from "../plan.ts"
import { textMessage, type Materials } from "../prompt-layout.ts"
import { Rejected, toRejected } from "../rejected.ts"
import { roleRequest, type DetailedRequest } from "../hat-request.ts"
import { compilingRoles, type ResolvedAgents } from "../story-agents.ts"
import type { MessageSubzone, MessageZone, OmittedItem, SourceRef, Span } from "../trace.ts"
import type { ModelRouter } from "./env.ts"
import { observeInput } from "./observation.ts"
import { StandingMessage, workFacts, type CompiledWork } from "./prompt.ts"
import { prepareHat } from "./prompt-parts.ts"
import { NoteJson, TranscriptTurn } from "./transcript.ts"

const optional = Schema.optionalKey

/** A handbook page, for a role whose knowledge names it. */
const Page = /* @__PURE__ */ (() =>
  Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    description: optional(Schema.String),
    sections: Schema.Array(Schema.Struct({ anchor: Schema.String, heading: Schema.String, text: Schema.String })),
  }))()

/** What a call says of the role it asks and of what that role reads. */
export const roleFields = /* @__PURE__ */ (() => ({
  /** A role by its id, or one of the call's own. */
  agent: Schema.Union([Schema.String, AgentDefinition]),
  /** Which of its works. */
  work: Schema.String,
  /** This call's settings, over the ones the role has. */
  delta: optional(AgentDelta),
  /** The Hat it wears here, whatever its settings name. */
  hat: optional(Hat),
  /** What the holes in the Hat's texts are filled with. */
  names: optional(Names),
  /** The words for each `input` slot of the work's prompt: one text, or messages with roles of their own. */
  materials: optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(StandingMessage)]))),
  execution: optional(ExecutionMode),
  /** The handbook pages the role's knowledge names, before a tavern's own. */
  pages: optional(Schema.Array(Page)),
  // what a role with those packs on may look things up in
  turns: optional(Schema.Array(TranscriptTurn)),
  notes: optional(Schema.Array(NoteJson)),
  state: optional(Schema.Json),
}))()

const RoleCall = /* @__PURE__ */ (() => Schema.Struct(roleFields))()
export type RoleCall = typeof RoleCall.Type

/** Where a role may be run from: the player's own programs. A model calls from the other surfaces, and a loop that could
 *  open a loop would spend without end and step around what its own role was granted. */
export const ROLE_SURFACES: readonly Surface[] = ["http", "sdk"]

let house: ResolvedAgents | undefined
/** The roles a call may name with no roster around it: every one that ships, companions too, as a tavern knows them. */
const houseAgents = () => (house ??= resolveAgents({}, HOUSE_AGENTS))

const roleOf = (call: RoleCall, router: Pick<ModelRouter["Service"], "agents" | "cardId">): ResolvedAgent => {
  if (call.delta?.externalMcp?.length)
    throw new Rejected({ message: "a call cannot grant outside tools: the player does, in the role's settings" })
  if (typeof call.agent !== "string") {
    const { id } = call.agent
    return resolveAgents(call.delta ? { [id]: call.delta } : {}, [call.agent])[id]
  }
  const known = router.agents?.() ?? houseAgents()
  const id = Object.hasOwn(known, call.agent) ? call.agent : agentIdOf(call.agent, router.cardId)
  if (!Object.hasOwn(known, id)) throw new Rejected({ message: `No agent ${call.agent}` })
  const { definition, delta } = known[id]
  return resolveAgents({ [id]: overlayDelta(delta, call.delta) }, [definition])[id]
}

const hatOf = (call: RoleCall, role: ResolvedAgent, hatBy: ModelRouter["Service"]["hat"]): Hat | undefined => {
  const { contract, settings } = resolveWork(role, call.work)
  if (call.hat) {
    if (!contract.prompt.parts.some((p) => p.kind === "hat"))
      throw new Rejected({ message: `${role.definition.name} wears no Hat for its ${call.work}` })
    return normalizeHatDelivery(call.hat)
  }
  const found = settings.hat === undefined ? undefined : hatBy(settings.hat)
  if (!found && settings.hat !== undefined && call.delta?.works?.[call.work]?.hat === settings.hat)
    throw new Rejected({ message: `No Hat ${settings.hat}` })
  return found
}

/** A role's work as a call opened it, before any model is known. */
export interface OpenedRole {
  readonly role: ResolvedAgent
  readonly question: Pick<Question, "hat" | "pages" | "equipped" | "execution">
  /** Only what the call handed in: outside tools, the catalog, the sandbox and the player are never lent here. */
  readonly grants: InvocationGrants
}

export const openRole = (
  call: RoleCall,
  router: Pick<ModelRouter["Service"], "agents" | "cardId" | "hat">,
  pages: readonly DocPage[] = [],
  /** The call brings tools of its own to the loop. */
  equipped = false,
): OpenedRole => {
  const role = roleOf(call, router)
  const hat = hatOf(call, role, router.hat)
  const capabilities = new Set<CapabilityPack>()
  if (call.turns) capabilities.add("history")
  if (call.notes) capabilities.add("notes")
  if (call.state !== undefined) capabilities.add("state")
  return {
    role,
    question: {
      ...(hat && { hat }),
      pages: [...(call.pages ?? []), ...pages],
      ...(equipped && { equipped }),
      ...(call.execution && { execution: call.execution }),
    },
    grants: { capabilities },
  }
}

/** What an opened role's packs read: the call's own turns, notes and state. */
export const viewOf = (call: RoleCall, role: ResolvedAgent) =>
  observeInput(call, call.state === undefined ? {} : { state: call.state }, isCompanion(role))

interface Place {
  readonly role: "system" | "user"
  readonly zone: MessageZone
  readonly subzone: MessageSubzone
  readonly kind: Span["kind"]
}
const asked: Place = { role: "user", zone: "input", subzone: "input", kind: "input" }
/** Who a slot speaks as and which zone it belongs to, by the names the built-in roles use. Any other is the caller's side
 *  of the request. */
const PLACES: Readonly<Record<string, Place>> = {
  base: { role: "system", zone: "head", subzone: "lead", kind: "lead" },
  standing: { role: "system", zone: "head", subzone: "standing_context", kind: "fragment" },
  fiction: { role: "system", zone: "head", subzone: "fiction", kind: "fiction" },
  boundContext: { role: "system", zone: "head", subzone: "standing_context", kind: "context" },
  history: { role: "user", zone: "history", subzone: "history", kind: "history" },
  reference: { role: "system", zone: "turn", subzone: "context", kind: "context" },
  turn: { role: "system", zone: "turn", subzone: "turn", kind: "turn" },
  tail: { role: "system", zone: "tail", subzone: "tail", kind: "tail" },
}
const placeOf = (slot: string): Place => (Object.hasOwn(PLACES, slot) ? PLACES[slot] : asked)

const materialsOf = (call: RoleCall, role: ResolvedAgent, invocation: PreparedInvocation, omitted: OmittedItem[]) => {
  const slots = invocation.contract.prompt.parts.flatMap((p) => (p.kind === "input" ? [p.slot] : []))
  const supplied = call.materials ?? {}
  for (const slot of Object.keys(supplied))
    if (!slots.includes(slot))
      throw new Rejected({
        message: `${role.definition.name}'s ${call.work} has no "${slot}" in its prompt: ${slots.length ? slots.join(", ") : "it takes no material"}`,
      })
  const say = (place: Place, text: string, source: SourceRef, as: Message["role"] = place.role): DocumentMessage =>
    textMessage(
      { role: as, content: text } as Message & { content: string },
      place.zone,
      place.subzone,
      source,
      place.kind,
    )
  const fill =
    (slot: string) =>
    (own?: string): readonly DocumentMessage[] => {
      const place = placeOf(slot)
      const source: SourceRef = { kind: "runtime", label: slot, path: `materials.${slot}` }
      if (!Object.hasOwn(supplied, slot)) {
        if (own)
          return [say(place, own, { kind: "local", path: `agents.${role.definition.id}`, label: role.definition.name })]
        omitted.push({ category: "turn", id: slot, reason: "empty_slot", source })
        return []
      }
      const given = supplied[slot]
      const messages = typeof given === "string" ? [{ role: place.role, text: given }] : given
      const spoken = messages.flatMap((m): DocumentMessage[] => {
        const label = "label" in m ? m.label : undefined
        const id = "id" in m ? m.id : undefined
        return m.text.trim()
          ? [say(place, m.text, { ...source, ...(label && { label }), ...(id && { fragmentId: id }) }, m.role)]
          : []
      })
      if (!spoken.length) omitted.push({ category: "turn", id: slot, reason: "empty_text", source })
      return spoken
    }
  return Object.fromEntries(slots.map((slot) => [slot, fill(slot)])) satisfies Materials
}

/** The document an opened role reads, for the model it runs on when there is one. */
export const roleDocument = (
  call: RoleCall,
  role: ResolvedAgent,
  invocation: PreparedInvocation,
  model?: Model,
): DetailedRequest => {
  const { kind } = invocation.contract.completion
  const worn = invocation.hat && prepareHat(invocation.hat, call.names ?? {})
  const document = roleRequest(
    invocation.layout,
    (omitted) => materialsOf(call, role, invocation, omitted),
    {
      ...(model && { reasoningBack: model.reasoningBack, format: model.format, model: nameOf(model.model) }),
      omitted: [...invocation.omitted, ...(worn?.omitted ?? [])],
      ...(worn && { hat: worn.hat, hatSources: worn.sources }),
    },
    kind === "prose" || kind === "text",
  )
  if (!document.messages.length)
    throw new Rejected({ message: `${role.definition.name}'s ${call.work} has nothing to read: no slot was filled` })
  return document
}

/** A role's document as an outside caller reads it: what would be sent, where each part came from, what was left out, and
 *  how the role works here. */
export interface CompiledAgentPrompt
  extends Pick<DetailedRequest, "messages" | "traces" | "omitted" | "tool" | "wrap">, CompiledWork {
  /** What the role itself is told, apart from this call's material. */
  readonly instructions: InstructionProjection
}

export const AgentPromptInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    ...roleFields,
    /** Compiled as for a call that brings tools of its own. */
    equipped: optional(Schema.Boolean),
  }))()

export const promptAgentOp = /* @__PURE__ */ defineOp({
  name: "prompt.agent",
  title: "Compile a role's document",
  description:
    "Compile the document one role would read for one of its works, from materials given by slot, without a model call.",
  input: AgentPromptInput,
  output: /* @__PURE__ */ (() =>
    Schema.Struct({
      messages: Schema.Array(Schema.Json),
      traces: Schema.Array(Schema.Json),
      omitted: Schema.Array(Schema.Json),
      tool: optional(Schema.Json),
      wrap: optional(Schema.Json),
      instructions: Schema.Json,
      execution: ExecutionMode,
      capabilities: Schema.Array(Schema.String),
      effort: optional(Schema.String),
    }))(),
  effects: {},
  tier: "deferred",
  surfaces: ROLE_SURFACES,
  example: { agent: "builtin:sweep", work: "title", materials: { conversation: "How do I save a card?" } },
  run: ({ equipped, ...call }, { ports }) =>
    Effect.flatMap(compilingRoles(), (router) =>
      Effect.try({
        try: (): CompiledAgentPrompt => {
          const { role, question, grants } = openRole(call, router, ports.pages, equipped)
          const execution = question.execution ?? (equipped ? "agent" : undefined)
          const invocation = openHandle(role, grants).prepare(call.work, {
            ...question,
            ...(execution && { execution }),
          })
          const { wrap, ...document } = roleDocument(call, role, invocation)
          // no connection is named, so the marks a vendor's cache is made from are only taken off
          const plain = (messages: Message[]) => compileCache({ cadence: "oneshot" }, messages).messages
          return {
            ...document,
            messages: plain(document.messages),
            ...(wrap && { wrap: { ...wrap, messages: plain(wrap.messages) } }),
            instructions: invocation.instructions,
            ...workFacts(invocation),
          }
        },
        catch: toRejected,
      }),
    ),
})
