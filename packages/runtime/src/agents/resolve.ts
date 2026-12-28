import { Rejected } from "../rejected.ts"
import { revisionHash } from "../storage.ts"
import type { HatId } from "../ids.ts"
import type { AgentDefinition, AgentDelta, AgentDeltas, KnowledgeMode, Permission } from "./definition.ts"
import { BUILTIN_AGENTS } from "./builtin.ts"

export interface ResolvedAgent {
  readonly definition: AgentDefinition
  readonly delta: AgentDelta
  readonly model?: NonNullable<AgentDelta["model"]>
  readonly modelSource?: string
  readonly hat?: HatId
  readonly effort?: AgentDelta["effort"]
  readonly permission: Permission
  readonly knowledge: Readonly<Record<string, KnowledgeMode>>
  readonly externalMcp: NonNullable<AgentDelta["externalMcp"]>
  readonly userAdditions?: string
  readonly revision: string
}

/** A role a card brought with it. What it may read is decided by this origin, never by what its card declares. */
export const isCompanion = (role: Pick<ResolvedAgent, "definition"> | undefined): boolean =>
  !!role?.definition.id.startsWith("card:")

/** What a theater's request can put in a companion's prompt (request.ts, the `record` stage). */
const PRODUCT_SLOTS = ["base", "standing", "reference", "scene", "task"] as const

/** A companion writes a theater's product and nothing else, so its card is refused for a part no request would fill. */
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
    if (name !== "product") refuse(`cannot do "${name}": a companion's work is "product"`)
    if (work.completion.kind !== "json") refuse("answers its theater's schema, so its product completes as json")
    for (const part of work.prompt.parts) {
      if (part.kind === "delivery" || part.kind === "knowledge") refuse(`has no ${part.kind} to put in its prompt`)
      if (part.kind === "hat" && part.slot !== "review.head") refuse(`cannot wear a Hat's "${part.slot}"`)
      if (part.kind !== "input") continue
      if (!(PRODUCT_SLOTS as readonly string[]).includes(part.slot))
        refuse(`has no "${part.slot}" to put in its prompt: ${PRODUCT_SLOTS.join(", ")}`)
      if (part.slot !== "base" && (part.text !== undefined || part.withTools !== undefined))
        refuse(`writes its own words as "base" or a literal: "${part.slot}" is filled by the turn`)
    }
    if (!work.prompt.parts.some((p) => p.kind === "input" && p.slot === "task")) refuse("never asks its theater's task")
  }
}

/** Only local identifiers can name another companion. A card cannot declare its own library or network authority. */
export function cardAgents(cardId: string, definitions: readonly AgentDefinition[]): readonly AgentDefinition[] {
  const qualify = (id: string) => `card:${cardId}:${id}`
  const local = new Set(definitions.map((d) => d.id))
  if (local.size !== definitions.length) throw new Rejected({ message: "Duplicate companion id" })
  return definitions.map((d) => {
    if (d.id.includes(":")) throw new Rejected({ message: "A companion needs a local id" })
    checkCompanion(d)
    const follows = d.follows && local.has(d.follows) ? qualify(d.follows) : d.follows
    if (d.follows && !local.has(d.follows) && !BUILTIN_AGENTS.some((b) => b.id === d.follows))
      throw new Rejected({ message: `Unknown role ${d.follows}` })
    return {
      ...d,
      id: qualify(d.id),
      ...(follows && { follows }),
      permission: "readonly",
      capabilities: d.capabilities.map((pack) => ({
        ...pack,
        capabilities: pack.capabilities.filter(
          ({ kind }) => kind !== "catalog" && kind !== "external" && kind !== "ask",
        ),
      })),
    }
  })
}

const own = <A>(entries: Readonly<Record<string, A>>, id: string) =>
  Object.hasOwn(entries, id) ? entries[id] : undefined

/** A follow edge carries a model only. Revisions cover the stored delta even when its model comes from elsewhere. */
export function resolveAgents(
  deltas: AgentDeltas,
  definitions: readonly AgentDefinition[] = BUILTIN_AGENTS,
): Readonly<Record<string, ResolvedAgent>> {
  const registry = new Map(definitions.map((d) => [d.id, d]))
  if (registry.size !== definitions.length) throw new Rejected({ message: "Duplicate agent id" })
  const bindings = new Map<string, Pick<ResolvedAgent, "model" | "modelSource">>()
  const binding = (definition: AgentDefinition) => {
    const path = new Set<string>()
    let current: AgentDefinition | undefined = definition
    while (current && !bindings.has(current.id)) {
      const { id, follows }: AgentDefinition = current
      if (path.has(id)) throw new Rejected({ message: `Cyclic model inheritance at ${id}` })
      path.add(id)
      current = follows ? registry.get(follows) : undefined
      if (follows && !current) throw new Rejected({ message: `Unknown role ${follows}` })
    }
    let result = current ? bindings.get(current.id)! : {}
    for (const id of [...path].reverse()) {
      const model = own(deltas, id)?.model
      if (model) result = { model, modelSource: id }
      bindings.set(id, result)
    }
    return result
  }
  return Object.fromEntries(
    definitions.map((definition) => {
      const delta = own(deltas, definition.id) ?? {}
      const knowledge = Object.fromEntries(
        definition.knowledge.map(({ id, defaultMode }) => [id, own(delta.knowledge ?? {}, id) ?? defaultMode]),
      )
      const allows = (kind: "catalog" | "external") =>
        definition.capabilities.some((p) => p.capabilities.some((c) => c.kind === kind))
      return [
        definition.id,
        {
          definition,
          delta,
          ...binding(definition),
          ...(delta.hat?.kind === "use" && { hat: delta.hat.id }),
          ...(delta.effort && { effort: delta.effort }),
          permission: allows("catalog") ? (delta.permission ?? definition.permission) : definition.permission,
          knowledge,
          externalMcp: allows("external") ? (delta.externalMcp ?? []) : [],
          ...(delta.userAdditions && { userAdditions: delta.userAdditions }),
          revision: revisionHash(delta),
        } satisfies ResolvedAgent,
      ]
    }),
  )
}
