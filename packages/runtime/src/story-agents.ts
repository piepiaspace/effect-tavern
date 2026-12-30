// Domain dispatch. A provider phase is a historical wire name. The work selects a role and its contract.
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { Effect, Option, Schema } from "effect"
import {
  AgentDelta,
  normalizeDelta,
  openHandle,
  resolveAgents,
  resolveWork,
  type CapabilityPack,
  type InvocationGrants,
  type PromptLayout,
  type Question,
  type ResolvedAgent,
} from "./agents/index.ts"
import { ModelRouter, type CallAbout, type ModelRouteSlot } from "./capabilities/env.ts"
import { Hat, normalizeHatDelivery } from "./fragment.ts"
import type { StoryNarratorChoice } from "./layer.ts"
import type { ExecutionMode } from "./plan.ts"
import { Rejected, toRejected } from "./rejected.ts"
import type { Ask } from "./request.ts"
import type { Phase } from "./session.ts"
import { revisionHash } from "./storage.ts"
import type { TheaterInputPhase } from "./theater.ts"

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

/** The role a story's work belongs to. */
export const agentOfWork = (work: StoryWork): string => roleIds[work]
/** The provider phase a work's calls are named by. */
export const phaseOfWork = (work: StoryWork): Phase => {
  switch (work) {
    case "narrate":
    case "polish":
    case "lookup":
    case "record":
      return work
    case "product":
      return "record"
    default:
      return "direct"
  }
}

export const isStoryWork = (work: string | undefined): work is StoryWork =>
  work !== undefined && Object.hasOwn(roleIds, work)

let defaults: ResolvedAgents | undefined
export const defaultAgents = () => (defaults ??= resolveAgents({}))

/** Apply a story's minimal narrator override (`model`, `hat`) onto `builtin:narrator`'s `narrate` work alone.
 *  - `model: Pair` overrides `narrate.model`; `null`/`undefined` keeps host `narrate.model`.
 *  - `hat: HatId` wears that Hat on `narrate`; `null` explicitly wears no Hat; `undefined` keeps host `narrate.hat`. */
export const withStoryNarrator = (
  agents: ResolvedAgents,
  narrator: StoryNarratorChoice | undefined,
): ResolvedAgents => {
  if (!narrator || (narrator.model == null && narrator.hat === undefined)) return agents
  const base = agents["builtin:narrator"]
  if (!base) return agents
  const prevWork = base.delta.works?.["narrate"] ?? {}
  const nextWork = { ...prevWork }
  if (narrator.model != null) nextWork.model = narrator.model
  if (narrator.hat === null) delete nextWork.hat
  else if (narrator.hat !== undefined) nextWork.hat = narrator.hat
  const delta = normalizeDelta({
    ...base.delta,
    works: { ...base.delta.works, narrate: nextWork },
  })
  return {
    ...agents,
    "builtin:narrator": {
      ...base,
      delta,
      revision: revisionHash(delta),
    },
  }
}

/** The roles a caller outside any tavern works with: the player's settings by role id, and the Hats those name. */
export const RolesInput = /* @__PURE__ */ (() =>
  Schema.Struct({
    settings: Schema.optionalKey(Schema.Record(Schema.String, AgentDelta)),
    hats: Schema.optionalKey(Schema.Array(Hat)),
  }))()
export type RolesInput = typeof RolesInput.Type

export const rolesOf = ({ settings = {}, hats = [] }: RolesInput) => {
  const agents = resolveAgents(settings)
  return {
    agents: () => agents,
    hat: (id: string) => {
      const found = hats.find((h) => h.id === id)
      return found && normalizeHatDelivery(found)
    },
  }
}

export const roleForWork = (work: StoryWork, agents = defaultAgents()) => {
  const id = roleIds[work]
  const role = Object.hasOwn(agents, id) && agents[id]
  if (!role || !Object.hasOwn(role.definition.works, work))
    throw new Rejected({ message: `No ${work} work on agent ${id}` })
  return role
}

/** Only the story resources the host can supply to this work. StageView further limits reads to supplied inputs. A
 *  product written in the `scene` phase has no state to read: record is still settling it. */
export const storyGrants = (work: StoryWork, sandbox: boolean, inputPhase?: TheaterInputPhase) => {
  const capabilities = new Set<CapabilityPack>(["lore", "history", "notes", "state"])
  if (inputPhase === "scene") capabilities.delete("state")
  if (work === "lookup") {
    capabilities.add("external")
    capabilities.add("decide")
  }
  if (work === "record") capabilities.add("validate")
  if (sandbox) capabilities.add("sandbox")
  return { capabilities }
}

/** A model that cannot do what the work says it must is refused before anything is sent. */
const checkDemands = (role: ResolvedAgent, work: string, model: Model) => {
  const can = {
    tools: model.tools !== false,
    structured: model.structured !== "json",
    prefill: model.prefill,
    reasoningBack: !!model.reasoningBack,
  }
  const missing = (resolveWork(role, work).contract.demands?.needs ?? []).filter((n) => !can[n])
  if (missing.length)
    throw new Rejected({ message: `${role.definition.name} needs a model with ${missing.join(", ")} for its ${work}` })
}

/** The form a story work takes: its role's, in one request where its answer allows that and `tools` says its model takes
 *  none. The model is asked about only when the role would loop. */
export const storyForm = (
  work: StoryWork,
  role: ResolvedAgent,
  {
    sandbox = false,
    inputPhase,
    tools,
  }: { readonly sandbox?: boolean; readonly inputPhase?: TheaterInputPhase; readonly tools: () => boolean },
): ExecutionMode => {
  const handle = openHandle(role, storyGrants(work, sandbox, inputPhase))
  const form = handle.prepare(work, { tools: true }).execution
  return form === "agent" && !tools() ? handle.prepare(work, { tools: false }).execution : form
}

/** Why a loop cannot run on a model without tool calls: only prose gets here, the rest is answered in one request. */
export const loopRefusal = ({ definition, delta }: ResolvedAgent, work: string) => {
  const packs = definition.capabilities
    .filter((p) => definition.works[work].packs.includes(p.id) && (delta.packs?.[p.id] ?? p.enabled !== "optional"))
    .map((p) => `"${p.label}"`)
  if (!packs.length)
    return new Rejected({
      message: `This turn looks things up as it is written, and ${definition.name}'s model takes no tool calls. Choose a model that does in Settings → Agent, or reword the turn.`,
    })
  return new Rejected({
    message: `${definition.name} has ${packs.join(", ")} on, and its model takes no tool calls. Choose a model that does, or turn it off in Settings → Agent.`,
  })
}

interface WorkOptions<Raw = unknown, Accepted = Raw> {
  readonly execution?: ExecutionMode | undefined
  readonly sandbox?: boolean
  /** The phase a product is written in (theater.ts): what it may read follows from it. */
  readonly inputPhase?: TheaterInputPhase | undefined
  /** Worn whatever the work's settings say: the hat a prompt compiler was handed. */
  readonly hat?: Hat | undefined
  readonly codec?: Question<Raw, Accepted>["codec"]
  readonly evidence?: Question<Raw, Accepted>["evidence"]
}

type Roles = Pick<ModelRouter["Service"], "agents" | "hat">

/** A role's work on the model it was given: its invocation, the model at the work's effort, and what each of its calls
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
  // a form the caller named itself is held to by the protocol check of the call (provider conflicts)
  if (!question.execution && invocation.execution === "agent" && model.tools === false) throw loopRefusal(role, work)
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

/** A story work on the model it was given, under what a story lends it and the Hat it wears. */
export const storyInvocation = <Raw = unknown, Accepted = Raw>(
  router: Roles,
  work: StoryWork,
  model: Model,
  options: WorkOptions<Raw, Accepted> = {},
) => {
  const role = roleForWork(work, router.agents?.())
  const hatId = resolveWork(role, work).settings.hat
  return roleInvocation<Raw, Accepted>(
    role,
    work,
    model,
    {
      hat: options.hat ?? (hatId === undefined ? undefined : router.hat(hatId)),
      execution: options.execution,
      codec: options.codec,
      evidence: options.evidence,
    },
    storyGrants(work, !!options.sandbox, options.inputPhase),
  )
}

/** A story work opened on the router's own model for it. */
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
    const role = yield* attempt(() => roleForWork(work, router.agents?.()))
    const model = yield* router.modelFor(slot, { ...about, agent: { id: role.definition.id, work } })
    return yield* attempt(() => storyInvocation(router, work, model, options))
  })

/** A decision pass reads a role's settings for nothing but its name: the decision model has its own connection. */
export const decisionAgent = (work: StoryWork, agents?: ResolvedAgents) => ({
  id: roleForWork(work, agents).definition.id,
  work,
})

/** The roles a prompt is compiled for with no model asked: the ones its caller names, else those of the tavern it is
 *  compiled in, else the built-in ones. */
export const compilingRoles = (roles?: RolesInput) =>
  Effect.map(Effect.serviceOption(ModelRouter), (around): Pick<ModelRouter["Service"], "agents" | "hat"> => {
    const router = Option.getOrUndefined(around)
    if (!roles) return router ?? { hat: () => undefined }
    const named = rolesOf(roles)
    return { ...named, hat: (id: string) => named.hat(id) ?? router?.hat(id) }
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
