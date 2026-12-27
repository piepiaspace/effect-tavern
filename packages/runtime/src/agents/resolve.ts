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

/** Only local identifiers can name another companion. A card cannot declare its own library or network authority. */
export function cardAgents(cardId: string, definitions: readonly AgentDefinition[]): readonly AgentDefinition[] {
  const qualify = (id: string) => `card:${cardId}:${id}`
  const local = new Set(definitions.map((d) => d.id))
  if (local.size !== definitions.length) throw new Rejected({ message: "Duplicate companion id" })
  return definitions.map((d) => {
    if (d.id.includes(":")) throw new Rejected({ message: "A companion needs a local id" })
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
