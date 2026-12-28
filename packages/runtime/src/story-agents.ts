// Domain dispatch. A provider phase is a historical wire name. The work selects a role and its contract.
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Option, Schema } from "effect"
import {
  AgentDefinition,
  AgentDelta,
  BUILTIN_AGENTS,
  cardAgents,
  openHandle,
  resolveAgents,
  type CapabilityPack,
  type InvocationGrants,
  type PromptLayout,
  type Question,
  type ResolvedAgent,
} from "./agents/index.ts"
import { ModelRouter, type CallAbout, type ModelRouteSlot } from "./capabilities/env.ts"
import { Hat, normalizeHatDelivery } from "./fragment.ts"
import { CardId } from "./ids.ts"
import type { ExecutionMode } from "./plan.ts"
import { Rejected, toRejected } from "./rejected.ts"
import type { Ask } from "./request.ts"

export type ResolvedAgents = Readonly<Record<string, ResolvedAgent>>
export type StoryWork =
  | "narrate"
  | "polish"
  | "lookup"
  | "record"
  | "dream"
  | "dreamPick"
  | "product"
  | "motifs"
  | "cue"
  | "judge"

const roleIds = {
  narrate: "builtin:narrator",
  polish: "builtin:narrator",
  lookup: "builtin:worldkeeper",
  record: "builtin:worldkeeper",
  dream: "builtin:worldkeeper",
  dreamPick: "builtin:worldkeeper",
  product: "builtin:worldkeeper",
  motifs: "builtin:sweep",
  cue: "builtin:sweep",
  judge: "builtin:sweep",
} as const satisfies Record<StoryWork, string>

export const isStoryWork = (work: string | undefined): work is StoryWork =>
  work !== undefined && Object.hasOwn(roleIds, work)

let defaults: ResolvedAgents | undefined
export const defaultAgents = () => (defaults ??= resolveAgents({}))

/** The roles a caller outside any tavern works with: the player's settings by role id, the Hats those name, and the card
 *  whose companions its theaters name. */
export const RolesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    settings: Schema.optionalKey(Schema.Record(Schema.String, AgentDelta)),
    hats: Schema.optionalKey(Schema.Array(Hat)),
    card: Schema.optionalKey(Schema.Struct({ id: CardId, agents: Schema.optionalKey(Schema.Array(AgentDefinition)) })),
  }))()
export type RolesInput = typeof RolesInput.Type

export const rolesOf = ({ settings = {}, hats = [], card }: RolesInput) => {
  const agents = resolveAgents(settings, [...BUILTIN_AGENTS, ...(card?.agents ? cardAgents(card.id, card.agents) : [])])
  return {
    agents: () => agents,
    hat: (id: string) => {
      const found = hats.find((h) => h.id === id)
      return found && normalizeHatDelivery(found)
    },
    ...(card && { cardId: card.id }),
  }
}

export const roleForWork = (work: StoryWork, agents = defaultAgents(), id: string = roleIds[work]) => {
  const role = Object.hasOwn(agents, id) && agents[id]
  if (!role || !Object.hasOwn(role.definition.works, work))
    throw new Rejected({ message: `No ${work} work on agent ${id}` })
  return role
}

/** A theater's `agentRef` as a role id: a card's own companion by its local name, any role by its whole one. */
export const agentIdOf = (ref: string, cardId: string | undefined) =>
  ref.includes(":") || !cardId ? ref : `card:${cardId}:${ref}`

/** Only the story resources the host can supply to this work. StageView further limits reads to supplied inputs. */
export const storyGrants = (work: StoryWork, sandbox: boolean) => {
  const capabilities = new Set<CapabilityPack>(["lore", "history", "notes", "state"])
  if (work === "lookup") {
    capabilities.add("external")
    capabilities.add("decide")
  }
  if (work === "record") capabilities.add("validate")
  if (sandbox) capabilities.add("sandbox")
  return { capabilities }
}

/** The Hat a work wears: its role's. Motifs are part of keeping the world and wear the Worldkeeper's. */
export const hatOfWork = (work: string, role: ResolvedAgent, agents?: ResolvedAgents) =>
  (work === "motifs" ? roleForWork("record", agents) : role).hat

/** A model that cannot do what the role says it must is refused before anything is sent. */
const checkDemands = (role: ResolvedAgent, work: string, model: Model) => {
  const { definition } = role
  const can = {
    tools: model.tools !== false,
    structured: model.structured !== "json",
    prefill: model.prefill,
    reasoningBack: !!model.reasoningBack,
  }
  const missing = [...definition.model.needs, ...(definition.works[work].demands?.needs ?? [])].filter((n) => !can[n])
  if (missing.length)
    throw new Rejected({ message: `${definition.name} needs a model with ${[...new Set(missing)].join(", ")}` })
}

interface WorkOptions<Raw = unknown, Accepted = Raw> {
  readonly execution?: ExecutionMode | undefined
  readonly sandbox?: boolean
  readonly role?: ResolvedAgent | undefined
  /** Worn whatever the role says: the hat a prompt compiler was handed. */
  readonly hat?: Hat | undefined
  readonly codec?: Question<Raw, Accepted>["codec"]
  readonly evidence?: Question<Raw, Accepted>["evidence"]
}

type Roles = Pick<ModelRouter["Service"], "agents" | "hat">

/** A role's work on the model it was given: its invocation, the model at the role's effort, and what each of its calls
 *  carries (the role as it ran, and the limits it declares). A story's works and the workshop's are both opened here. */
export const roleInvocation = <Raw = unknown, Accepted = Raw>(
  role: ResolvedAgent,
  work: string,
  model: Model,
  question: Omit<Question<Raw, Accepted>, "model"> = {},
  grants?: InvocationGrants,
) => {
  checkDemands(role, work, model)
  const invocation = openHandle(role, grants).prepare(work, { ...question, model })
  const resolved = invocation.effort ? { ...model, effort: invocation.effort } : model
  const agent = {
    id: role.definition.id,
    work,
    ...(model.provider && { provider: model.provider }),
    ...(invocation.hat && { hat: invocation.hat.id }),
    ...(resolved.effort && { effort: resolved.effort }),
  }
  return { invocation, resolved, about: { resolved, agent, call: invocation.call } }
}

/** A story work on the model it was given, under what a story lends it and the Hat its role wears. */
export const storyInvocation = <Raw = unknown, Accepted = Raw>(
  router: Roles,
  work: StoryWork,
  model: Model,
  options: WorkOptions<Raw, Accepted> = {},
) => {
  const agents = router.agents?.()
  const role = options.role ?? roleForWork(work, agents)
  const hatId = options.hat ? undefined : hatOfWork(work, role, agents)
  return roleInvocation<Raw, Accepted>(
    role,
    work,
    model,
    {
      hat: options.hat ?? (hatId === undefined ? undefined : router.hat(hatId)),
      execution: options.execution ?? (work === "dream" && !options.sandbox ? "direct" : undefined),
      codec: options.codec,
      evidence: options.evidence,
    },
    storyGrants(work, !!options.sandbox),
  )
}

/** A story work opened on the router's own model for its role. */
export const openWork = <Raw = unknown, Accepted = Raw>(
  router: Roles & Pick<ModelRouter["Service"], "modelFor">,
  work: StoryWork,
  {
    slot,
    about,
    ...options
  }: WorkOptions<Raw, Accepted> & { readonly slot: ModelRouteSlot; readonly about?: CallAbout },
) =>
  Effect.gen(function* () {
    const attempt = <A>(open: () => A) => Effect.try({ try: open, catch: toRejected })
    const role = options.role ?? (yield* attempt(() => roleForWork(work, router.agents?.())))
    const model = yield* router.modelFor(slot, { ...about, agent: { id: role.definition.id, work } })
    return yield* attempt(() => storyInvocation(router, work, model, { ...options, role }))
  })

/** A decision pass reads a role's settings for nothing but its name: the decision model has its own connection. */
export const decisionAgent = (work: StoryWork, agents?: ResolvedAgents) => ({
  id: roleForWork(work, agents).definition.id,
  work,
})

/** The roles a prompt is compiled for with no model asked: the ones its caller names, else those of the tavern it is
 *  compiled in, else the built-in ones. */
export const compilingRoles = (roles?: RolesInput) =>
  Effect.map(Effect.serviceOption(ModelRouter), (around): Pick<ModelRouter["Service"], "agents" | "hat" | "cardId"> => {
    const router = Option.getOrUndefined(around)
    if (!roles) return router ?? { hat: () => undefined }
    const named = rolesOf(roles)
    return { cardId: router?.cardId, ...named, hat: (id: string) => named.hat(id) ?? router?.hat(id) }
  })

const workOfAsk = (ask: Ask): StoryWork => {
  if (ask.stage === "direct") return ask.sleep
  return ask.stage === "record" && ask.asks?.length ? "product" : ask.stage
}
/** The built-in role's layout for an ask, for a request compiled with no role in hand. */
export const defaultLayout = (ask: Ask, hat: Hat | undefined): PromptLayout => {
  const work = workOfAsk(ask)
  const execution = "agent" in ask && ask.agent ? "agent" : "direct"
  return openHandle(roleForWork(work)).prepare(work, { hat, execution }).layout
}
