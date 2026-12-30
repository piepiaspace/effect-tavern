import { Rejected } from "../rejected.ts"
import { revisionHash } from "../storage.ts"
import type { AgentDefinition, AgentDelta, AgentDeltas, KnowledgeMode, WorkContract, WorkDelta } from "./definition.ts"
import { BUILTIN_AGENTS } from "./builtin.ts"
import { normalizeDelta } from "./delta.ts"

export interface ResolvedAgent {
  readonly definition: AgentDefinition
  readonly delta: AgentDelta
  readonly knowledge: Readonly<Record<string, KnowledgeMode>>
  readonly externalMcp: NonNullable<AgentDelta["externalMcp"]>
  readonly revision: string
}

/** One role's one work: what it is held to and what the player set on it. */
export interface ResolvedWork {
  readonly agent: string
  readonly work: string
  readonly contract: WorkContract
  readonly settings: WorkDelta
}

const own = <A>(entries: Readonly<Record<string, A>> | undefined, id: string) =>
  entries && Object.hasOwn(entries, id) ? entries[id] : undefined

/** The settings a work has are its own row and nothing else: no other work, role or install default is asked. */
export function resolveWork(role: Pick<ResolvedAgent, "definition" | "delta">, work: string): ResolvedWork {
  const { id, works } = role.definition
  const contract = own(works, work)
  if (!contract) throw new Rejected({ message: `Unknown work ${work} on ${id}` })
  return { agent: id, work, contract, settings: own(role.delta.works, work) ?? {} }
}

type Role = Pick<ResolvedAgent, "definition"> | undefined
/** A role a card brought with it. What it may read is decided by this origin, never by what its card declares. */
export const isCardRole = (role: Role): boolean => !!role?.definition.id.startsWith("card:")
/** One of the companions that ship (companions.ts). */
export const isShippedCompanion = (role: Role): boolean => !!role?.definition.id.startsWith("companion:")
/** One of the roles the tavern itself runs on (builtin.ts). */
export const isBuiltinRole = (role: Role): boolean => !!role?.definition.id.startsWith("builtin:")
/** @deprecated `isCardRole`. */
export const isCompanion = isCardRole

/** A theater's `agentRef` as a role id: a card's own companion by its local name, any role by its whole one. */
export const agentIdOf = (ref: string, cardId: string | undefined) =>
  ref.includes(":") || !cardId ? ref : `card:${cardId}:${ref}`

/** What a request can put in a companion's prompt, a theater's or a scene's media alike (request.ts). */
const COMPANION_SLOTS = ["base", "standing", "reference", "scene", "task"] as const

/** A companion writes a theater's product or a scene's media and nothing else, so its card is refused for a part no
 *  request would fill. */
const checkCompanion = (d: AgentDefinition) => {
  const refuse = (why: string) => {
    throw new Rejected({ message: `Companion "${d.id}" ${why}` })
  }
  if (d.knowledge.length) refuse("cannot carry handbook pages")
  for (const pack of d.capabilities)
    if (pack.enabled === "required")
      refuse(
        `cannot require its pack "${pack.id}": the player decides what a card's role may use ("default" or "optional")`,
      )
  for (const [name, work] of Object.entries(d.works)) {
    if (name !== "product" && name !== "media")
      refuse(`cannot do "${name}": a companion's works are "product" and "media"`)
    if (work.completion.kind !== "json") refuse(`answers a schema, so its ${name} completes as json`)
    for (const part of work.prompt.parts) {
      if (part.kind === "delivery" || part.kind === "knowledge") refuse(`has no ${part.kind} to put in its prompt`)
      if (part.kind === "hat" && part.slot !== "review.head") refuse(`cannot wear a Hat's "${part.slot}"`)
      if (part.kind !== "input") continue
      if (!(COMPANION_SLOTS as readonly string[]).includes(part.slot))
        refuse(`has no "${part.slot}" to put in its prompt: ${COMPANION_SLOTS.join(", ")}`)
      if (part.slot !== "base" && (part.text !== undefined || part.withTools !== undefined))
        refuse(`writes its own words as "base" or a literal: "${part.slot}" is filled by the turn`)
    }
    if (!work.prompt.parts.some((p) => p.kind === "input" && p.slot === "task")) refuse(`never asks its ${name}'s task`)
  }
}

/** A card's companions under their whole ids. A card cannot declare its own library authority. It may say a role is made
 *  to use outside tools; which, if any, is the player's grant on that role (`AgentDelta.externalMcp`). */
export function cardAgents(cardId: string, definitions: readonly AgentDefinition[]): readonly AgentDefinition[] {
  if (new Set(definitions.map((d) => d.id)).size !== definitions.length)
    throw new Rejected({ message: "Duplicate companion id" })
  return definitions.map((d) => {
    if (d.id.includes(":")) throw new Rejected({ message: "A companion needs a local id" })
    checkCompanion(d)
    return {
      ...d,
      id: `card:${cardId}:${d.id}`,
      capabilities: d.capabilities.map((pack) => ({
        ...pack,
        capabilities: pack.capabilities.filter(({ kind }) => kind !== "catalog" && kind !== "ask"),
      })),
    }
  })
}

/** Each role as its definition and the player's settings make it. Its revision covers those settings alone. */
export function resolveAgents(
  deltas: AgentDeltas,
  definitions: readonly AgentDefinition[] = BUILTIN_AGENTS,
): Readonly<Record<string, ResolvedAgent>> {
  if (new Set(definitions.map((d) => d.id)).size !== definitions.length)
    throw new Rejected({ message: "Duplicate agent id" })
  return Object.fromEntries(
    definitions.map((definition) => {
      const delta = normalizeDelta(own(deltas, definition.id) ?? {})
      const knowledge = Object.fromEntries(
        definition.knowledge.map(({ id, defaultMode }) => [id, own(delta.knowledge, id) ?? defaultMode]),
      )
      const allowsExternal = definition.capabilities.some((p) => p.capabilities.some((c) => c.kind === "external"))
      return [
        definition.id,
        {
          definition,
          delta,
          knowledge,
          externalMcp: allowsExternal ? (delta.externalMcp ?? []) : [],
          revision: revisionHash(delta),
        } satisfies ResolvedAgent,
      ]
    }),
  )
}
