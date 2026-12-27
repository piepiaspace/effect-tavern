// The owner's role controls. Only definitions travel with cards. Grants and model bindings stay in this library.
import {
  BUILTIN_AGENTS,
  capabilitiesFor,
  cardAgents,
  resolveAgents,
  openHandle,
  type AgentDefinition,
  type AgentDelta,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import type { Data } from "./data.ts"
import {
  APP_DEFAULT_RECENT_TOKENS,
  windowBudget,
  type WindowBudget,
  type WindowSetting,
} from "@effect-tavern/runtime/src/budget.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Pair, Phase, RouteStage } from "@effect-tavern/runtime/src/session.ts"
import { EXECUTABLE_STAGES, type StageExecution } from "@effect-tavern/runtime/src/plan.ts"
import { isStoryWork, roleForWork, type ResolvedAgents } from "@effect-tavern/runtime/src/story-agents.ts"
import { storyExecution } from "@effect-tavern/runtime/src/pipeline/plans.ts"
import { InvalidRequest } from "./errors.ts"

export const agentLibrary = (
  data: Data,
  sandbox: boolean,
  takesTools: (phase: Phase, pair?: Pair) => boolean,
  hatOf: (id: string) => Hat | undefined,
) => {
  const budgetIn = (install: WindowSetting | undefined): WindowBudget =>
    windowBudget({ install, defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  type Config = {
    version: number
    agents: ReturnType<typeof resolveAgents>
    deltas: ReturnType<typeof data.agents.list>
    cards: WeakMap<object, ReturnType<typeof resolveAgents>>
    budget?: WindowBudget
    execution?: StageExecution
    roster?: ResolvedAgents
  }
  let cached: Config | undefined
  const config = (): Config => {
    const version = data.configVersion()
    if (!cached || cached.version !== version) {
      const deltas = data.agents.list()
      cached = { version, deltas, agents: resolveAgents(deltas), cards: new WeakMap() }
    }
    return cached
  }
  const agents = () => config().agents
  const forCard = (card: Card) => {
    if (!card.agents?.length) return agents()
    const { cards, deltas } = config()
    const found = cards.get(card)
    if (found) return found
    const roles = resolveAgents(deltas, [...BUILTIN_AGENTS, ...cardAgents(card.id, card.agents)])
    cards.set(card, roles)
    return roles
  }
  /** The role a stage's call runs as: by its work when the call names one, else by the stage's own. */
  const roleFor = (phase: RouteStage, task?: string) => {
    if (phase === "author") return agents()["builtin:author"]
    return roleForWork(isStoryWork(task) ? task : phase === "direct" ? "dream" : phase, agents())
  }
  const budget = () => (config().budget ??= budgetIn(data.budget.read()))
  const execution = (): StageExecution => {
    const current = config()
    if (current.execution) return current.execution
    const stages = { ...storyExecution({ tools: {}, sandbox, agents: current.agents }) }
    for (const stage of EXECUTABLE_STAGES) {
      if (stages[stage] !== "agent") continue
      const phase = stage === "dream" ? "direct" : stage === "theater" ? "record" : stage
      if (!takesTools(phase, roleFor(phase).model)) stages[stage] = "direct"
    }
    return (current.execution = stages)
  }
  const all = () => {
    const current = config()
    if (current.roster) return current.roster
    const companions = data.agents
      .companions()
      .flatMap(({ card, agents }) => cardAgents(card, agents as readonly AgentDefinition[]))
    const roles = companions.length ? resolveAgents(current.deltas, [...BUILTIN_AGENTS, ...companions]) : current.agents
    current.roster = roles
    return roles
  }
  const list = () => Object.values(all())
  const get = (id: string) => {
    const roles = all()
    if (!Object.hasOwn(roles, id)) throw new InvalidRequest({ message: `Unknown agent ${id}` })
    return roles[id]
  }
  const instructions = (id: string, work?: string) => {
    const role = get(id)
    const works = role.definition.works
    const key = work ?? (Object.hasOwn(works, "chat") ? "chat" : Object.keys(works)[0])
    if (!Object.hasOwn(works, key)) throw new InvalidRequest({ message: `Unknown work ${key} on ${id}` })
    const stage = EXECUTABLE_STAGES.find((s) => (s === "theater" ? "product" : s) === key)
    return openHandle(role).prepare(key, {
      execution: stage && id.startsWith("builtin:") ? execution()[stage] : undefined,
      hat: role.hat === undefined ? undefined : hatOf(role.hat),
      pages: PAGES,
    }).instructions
  }
  const set = (id: string, delta: AgentDelta, rev?: string) => {
    const role = get(id)
    const packs = role.definition.capabilities
    const allows = (kind: "external" | "catalog") =>
      packs.some((pack) => pack.capabilities.some((c) => c.kind === kind))
    for (const [key, enabled] of Object.entries(delta.packs ?? {})) {
      const pack = packs.find((p) => p.id === key)
      if (!pack || (!enabled && pack.enabled === "required"))
        throw new InvalidRequest({ message: "Invalid capability pack " + key })
    }
    if (delta.externalMcp?.length) {
      if (!allows("external")) throw new InvalidRequest({ message: `External tools are unavailable for ${id}` })
      const servers = new Map(data.externalMcp.list().map((s) => [s.id, s]))
      const seen = new Set<string>()
      for (const mount of delta.externalMcp) {
        const server = servers.get(mount.serverId)
        if (!server || seen.has(mount.serverId))
          throw new InvalidRequest({ message: "Unknown or duplicate MCP server" })
        seen.add(mount.serverId)
        if (new Set(mount.tools).size !== mount.tools.length)
          throw new InvalidRequest({ message: "Duplicate MCP tool" })
        // A refresh can hide a granted tool. Keep its grant editable until the owner removes it.
        const held = role.externalMcp.find((m) => m.serverId === mount.serverId)?.tools ?? []
        const names = new Set(server.listing?.tools.map((t) => t.name))
        for (const name of mount.tools)
          if (!names.has(name) && !held.includes(name))
            throw new InvalidRequest({ message: `Unknown tool ${name} on ${mount.serverId}` })
      }
    }
    if (!allows("catalog") && delta.permission && delta.permission !== role.definition.permission)
      throw new InvalidRequest({ message: "This role is read-only" })
    for (const key of Object.keys(delta.knowledge ?? {}))
      if (!Object.hasOwn(role.knowledge, key)) throw new InvalidRequest({ message: `Unknown knowledge page ${key}` })
    data.agents.write(id, delta, rev)
    return list()
  }
  return {
    agents,
    /** Every role there is here: the built-in ones and the companions of every card on the shelf. */
    roster: all,
    forCard,
    roleFor,
    execution,
    budget,
    budgetIn,
    setBudget: (setting?: WindowSetting, rev?: string) => {
      data.budget.write(setting, rev)
      return budget()
    },
    externalGrants: (id: string, work: string) => {
      const role = agents()[id]
      return capabilitiesFor(role, role.definition.works[work]).has("external") ? role.externalMcp : []
    },
    roles: { get, list, instructions, set },
  }
}
