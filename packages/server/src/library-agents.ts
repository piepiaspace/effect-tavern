// The owner's role controls. Only definitions travel with cards. Grants and model bindings stay in this library.
import { capabilities, type Capabilities, type Model } from "@effect-tavern/provider"
import {
  capabilitiesFor,
  cardAgents,
  deltaProblems,
  resolveAgents,
  resolveWork,
  openHandle,
  type AgentDefinition,
  type AgentDelta,
  type ResolvedAgent,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { HOUSE_AGENTS } from "@effect-tavern/runtime/src/agents/companions.ts"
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
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import { EXECUTABLE_STAGES, type StageExecution } from "@effect-tavern/runtime/src/plan.ts"
import {
  isStoryWork,
  phaseOfWork,
  roleForWork,
  storyGrants,
  type ResolvedAgents,
  type StoryWork,
} from "@effect-tavern/runtime/src/story-agents.ts"
import { storyExecution } from "@effect-tavern/runtime/src/pipeline/plans.ts"
import { InvalidRequest } from "./errors.ts"

/** What a listed model can do, read off its connection's settings: no connection is opened for it. */
type RouteInfo = Capabilities
/** A model its provider does not list now. It counts as able: the call that needs it says what is wrong. */
const UNLISTED = { tools: true }

/** The name a model handed in whole (MODEL=fake, a test's own) is asked for a work by. */
export const envPhase = (work: string): Phase =>
  isStoryWork(work) ? phaseOfWork(work) : work === "chat" || work === "title" ? "direct" : "record"

export const agentLibrary = ({
  data,
  sandbox,
  env,
  pinned,
  hatOf,
}: {
  data: Data
  sandbox: boolean
  /** The model a caller handed in whole, for a work that names none; `pinned`: for every work. */
  env: ((phase: Phase) => Model) | undefined
  pinned: boolean
  hatOf: (id: string) => Hat | undefined
}) => {
  const budgetIn = (install: WindowSetting | undefined): WindowBudget =>
    windowBudget({ install, defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
  type Config = {
    version: number
    agents: ReturnType<typeof resolveAgents>
    deltas: ReturnType<typeof data.agents.list>
    cards: WeakMap<object, ReturnType<typeof resolveAgents>>
    routes?: ReadonlyMap<string, ReadonlyMap<string, RouteInfo>>
    budget?: WindowBudget
    execution?: StageExecution
    roster?: ResolvedAgents
  }
  let cached: Config | undefined
  const config = (): Config => {
    const version = data.configVersion()
    if (!cached || cached.version !== version) {
      const deltas = data.agents.list()
      cached = { version, deltas, agents: resolveAgents(deltas, HOUSE_AGENTS), cards: new WeakMap() }
    }
    return cached
  }
  const agents = () => config().agents
  const forCard = (card: Card) => {
    if (!card.agents?.length) return agents()
    const { cards, deltas } = config()
    const found = cards.get(card)
    if (found) return found
    const roles = resolveAgents(deltas, [...HOUSE_AGENTS, ...cardAgents(card.id, card.agents)])
    cards.set(card, roles)
    return roles
  }
  /** The role and the work a story's or a capability's call is of: the ones the call names, else the one role of
   *  the stage it is made in. */
  const workAt = (roles: ResolvedAgents, phase: Phase, task?: string, ref?: string) => {
    const work: StoryWork = isStoryWork(task) ? task : phase === "direct" ? "dream" : phase
    return { role: roleForWork(work, roles, ref), work }
  }
  /** Every listed model by its provider, indexed once for each configuration. */
  const routes = () =>
    (config().routes ??= new Map(
      data.providers.list().map((p) => {
        const models = new Map<string, RouteInfo>()
        for (const m of p.models)
          if (!models.has(m.id))
            models.set(m.id, capabilities({ format: m.format ?? p.defaultFormat, capabilities: m.capabilities }))
        return [p.id, models] as const
      }),
    ))
  /** What a work's model can do as the settings stand, nothing opened to find out; undefined: it has no model. */
  const route = (role: ResolvedAgent, work: string): Pick<RouteInfo, "tools"> | undefined => {
    const pair = pinned ? undefined : resolveWork(role, work).settings.model
    if (pair) return routes().get(pair.provider)?.get(pair.model) ?? UNLISTED
    return env && { tools: env(envPhase(work)).tools !== false }
  }
  /** Whether a work's model can loop. One with no model counts as able, and its call says what is missing. */
  const takesTools = (role: ResolvedAgent, work: string) => route(role, work)?.tools ?? true
  const budget = () => (config().budget ??= budgetIn(data.budget.read()))
  const execution = (): StageExecution => {
    const current = config()
    if (current.execution) return current.execution
    return (current.execution = storyExecution({
      sandbox,
      agents: current.agents,
      tools: (work) => takesTools(roleForWork(work, current.agents), work),
    }))
  }
  const all = () => {
    const current = config()
    if (current.roster) return current.roster
    const companions = data.agents
      .companions()
      .flatMap(({ card, agents }) => cardAgents(card, agents as readonly AgentDefinition[]))
    const roles = companions.length ? resolveAgents(current.deltas, [...HOUSE_AGENTS, ...companions]) : current.agents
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
    // A product runs in the form of the role that writes it, on its own model. The other stages have one role each.
    const stage = EXECUTABLE_STAGES.find((s) => s === key)
    const product = key === "product" && !takesTools(role, key) ? "direct" : undefined
    const hatId = resolveWork(role, key).settings.hat
    return openHandle(role, isStoryWork(key) ? storyGrants(key, sandbox) : undefined).prepare(key, {
      execution: stage ? execution()[stage] : product,
      hat: hatId === undefined ? undefined : hatOf(hatId),
      pages: PAGES,
    }).instructions
  }
  const check = (id: string, delta: AgentDelta) =>
    deltaProblems(get(id), delta, {
      models: (provider) => data.providers.get(provider)?.models.map((m) => m.id),
      hat: (hat) => !!data.hats.get(hat),
      externalTools: (server) => {
        const found = data.externalMcp.list().find((s) => s.id === server)
        return found && (found.listing?.tools.map((t) => t.name) ?? [])
      },
    })
  return {
    agents,
    /** Every role there is here: the ones that ship and the companions of every card on the shelf. */
    roster: all,
    forCard,
    workAt,
    route,
    execution,
    budget,
    budgetIn,
    setBudget: (setting?: WindowSetting, rev?: string) => {
      data.budget.write(setting, rev)
      return budget()
    },
    /** The outside tools the player granted a role for one of its works, as the settings stand; `roles`: whose, a card's
     *  companions with them. A role that is gone, or has no such work, has none. */
    externalGrants: (id: string, work: string, roles: ResolvedAgents = agents()) => {
      const role = Object.hasOwn(roles, id) ? roles[id] : undefined
      const contract = role && Object.hasOwn(role.definition.works, work) ? role.definition.works[work] : undefined
      return role && contract && capabilitiesFor(role, contract).has("external") ? role.externalMcp : []
    },
    roles: { get, list, instructions, check },
  }
}
