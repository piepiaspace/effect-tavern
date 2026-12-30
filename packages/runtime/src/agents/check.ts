// What a role may be set to, checked the same from every door: HTTP, the command line and the catalog. What a door
// narrows further is its own (catalog/writes.ts keeps external grants for the player). Browser-safe.
import type { AgentDelta, PromptPart } from "./definition.ts"
import { languageWorks } from "./delta.ts"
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
  { definition, externalMcp }: Pick<ResolvedAgent, "definition" | "externalMcp">,
  delta: AgentDelta,
  library: RoleReferences,
): readonly string[] {
  const problems: string[] = []
  const allowsExternal = definition.capabilities.some((pack) => pack.capabilities.some((c) => c.kind === "external"))
  for (const [name, { model, hat, userAdditions }] of Object.entries(delta.works ?? {})) {
    const work = Object.hasOwn(definition.works, name) ? definition.works[name] : undefined
    const at = `${definition.id} ${name}`
    if (!work) {
      problems.push(`no work ${name} on ${definition.id}: it has ${languageWorks(definition).join(", ")}`)
      continue
    }
    if (work.completion.kind === "decision") {
      problems.push(`${at} runs on the decision model and takes no settings of its own`)
      continue
    }
    if (model) {
      const models = library.models(model.provider)
      if (!models) problems.push(`${at}: no provider ${model.provider}`)
      else if (!models.includes(model.model))
        problems.push(`${at}: provider ${model.provider} lists no model ${model.model}`)
    }
    const takes = (kind: PromptPart["kind"]) => work.prompt.parts.some((part) => part.kind === kind)
    if (hat !== undefined) {
      if (!takes("hat")) problems.push(`${at} wears no hat`)
      else if (!library.hat(hat)) problems.push(`${at}: no hat ${hat}`)
    }
    if (userAdditions !== undefined && !takes("additions")) problems.push(`${at} takes no additions to its prompt`)
  }
  for (const id of Object.keys(delta.packs ?? {})) {
    const pack = definition.capabilities.find((p) => p.id === id)
    if (!pack) problems.push(`no capability pack ${id} on ${definition.id}`)
    else if (pack.enabled === "required") problems.push(`${definition.id} always keeps its pack ${id}`)
  }
  for (const id of Object.keys(delta.knowledge ?? {}))
    if (!definition.knowledge.some((page) => page.id === id))
      problems.push(`no knowledge page ${id} on ${definition.id}`)
  if (delta.externalMcp?.length && !allowsExternal) problems.push(`${definition.id} takes no external tools`)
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
