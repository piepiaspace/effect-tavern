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

/** One of the roles the tavern itself runs on (builtin.ts). */
export const isBuiltinRole = (role: Pick<ResolvedAgent, "definition"> | undefined): boolean =>
  !!role?.definition.id.startsWith("builtin:")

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
