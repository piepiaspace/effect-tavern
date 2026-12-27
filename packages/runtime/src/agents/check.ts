// What a role may be set to, checked the same from every door: HTTP, the command line and the catalog. What a door
// narrows further is its own (catalog/writes.ts keeps permission and external grants for the player). Browser-safe.
import type { AgentDelta } from "./definition.ts"
import type { ResolvedAgent } from "./resolve.ts"

/** What a delta may name, read off the library it is written to. */
export interface RoleReferences {
  /** The models a provider lists; none when there is no such provider. */
  readonly models: (provider: string) => readonly string[] | undefined
  readonly hat: (id: string) => boolean
  /** The tools an MCP server last listed; none when there is no such server. */
  readonly externalTools: (server: string) => readonly string[] | undefined
}

/** Why `delta` cannot stand on `role`, a line each; empty when it can. */
export function deltaProblems(
  { definition, externalMcp }: ResolvedAgent,
  delta: AgentDelta,
  library: RoleReferences,
): readonly string[] {
  const problems: string[] = []
  const allows = (kind: "external" | "catalog") =>
    definition.capabilities.some((pack) => pack.capabilities.some((c) => c.kind === kind))
  if (delta.model) {
    const { provider, model } = delta.model
    const models = library.models(provider)
    if (!models) problems.push(`no provider ${provider}`)
    else if (!models.includes(model)) problems.push(`provider ${provider} lists no model ${model}`)
  }
  if (delta.hat?.kind === "use" && !library.hat(delta.hat.id)) problems.push(`no hat ${delta.hat.id}`)
  if (delta.permission && delta.permission !== definition.permission && !allows("catalog"))
    problems.push(`${definition.id} is ${definition.permission}`)
  for (const [id, on] of Object.entries(delta.packs ?? {})) {
    const pack = definition.capabilities.find((p) => p.id === id)
    if (!pack) problems.push(`no capability pack ${id} on ${definition.id}`)
    else if (!on && pack.enabled === "required") problems.push(`${definition.id} needs its pack ${id}`)
  }
  for (const id of Object.keys(delta.knowledge ?? {}))
    if (!definition.knowledge.some((page) => page.id === id))
      problems.push(`no knowledge page ${id} on ${definition.id}`)
  if (delta.externalMcp?.length && !allows("external")) problems.push(`${definition.id} takes no external tools`)
  const mounted = new Set<string>()
  for (const { serverId, tools } of delta.externalMcp ?? []) {
    const listed = library.externalTools(serverId)
    if (!listed) problems.push(`no MCP server ${serverId}`)
    if (mounted.has(serverId)) problems.push(`MCP server ${serverId} is granted twice`)
    mounted.add(serverId)
    if (new Set(tools).size !== tools.length) problems.push(`MCP server ${serverId} has a tool granted twice`)
    // A refresh can hide a granted tool. Its grant stays editable until the player takes it back.
    const held = externalMcp.find((m) => m.serverId === serverId)?.tools
    for (const name of tools)
      if (listed && !listed.includes(name) && !held?.includes(name))
        problems.push(`MCP server ${serverId} lists no tool ${name}`)
  }
  return problems
}
