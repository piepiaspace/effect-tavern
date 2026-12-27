// Domain dispatch. A provider phase is a historical wire name. The work selects a role and its contract.
import type { Model } from "@effect-tavern/provider/src/call.ts"
import { openHandle, resolveAgents, type CapabilityPack, type Question, type ResolvedAgent } from "./agents/index.ts"
import type { ModelRouter } from "./capabilities/env.ts"
import type { ExecutionMode } from "./plan.ts"
import { Rejected } from "./rejected.ts"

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

let defaults: ResolvedAgents | undefined
export const defaultAgents = () => (defaults ??= resolveAgents({}))

export const roleForWork = (work: StoryWork, agents = defaultAgents(), id: string = roleIds[work]) => {
  const role = Object.hasOwn(agents, id) && agents[id]
  if (!role || !Object.hasOwn(role.definition.works, work))
    throw new Rejected({ message: `No ${work} work on agent ${id}` })
  return role
}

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

/** Standalone SDK calls can explicitly request probes on single-call JSON work.
 * Only a supplied branch and its read-only inputs are available to those calls. */
const probeWork = (role: ResolvedAgent, work: "product" | "polish"): ResolvedAgent => {
  const { definition } = role
  const contract = definition.works[work]
  const id = work + ".read"
  const kinds: CapabilityPack[] = work === "polish" ? ["lore", "history"] : ["lore", "history", "notes", "state"]
  return {
    ...role,
    definition: {
      ...definition,
      capabilities: [
        ...definition.capabilities,
        {
          id,
          label: "Read supplied context",
          enabled: "default",
          capabilities: kinds.map((kind) => ({ kind })),
        },
      ],
      works: { ...definition.works, [work]: { ...contract, packs: [id] } },
    },
  }
}

export const storyInvocation = <Raw = unknown, Accepted = Raw>(
  router: Pick<ModelRouter["Service"], "agents" | "hat">,
  work: StoryWork,
  model: Model,
  options: {
    execution?: ExecutionMode
    sandbox?: boolean
    role?: ResolvedAgent
    codec?: Question<Raw, Accepted>["codec"]
    evidence?: Question<Raw, Accepted>["evidence"]
  } = {},
) => {
  let role = options.role ?? roleForWork(work, router.agents?.())
  if (options.execution === "agent" && !options.role && !router.agents) {
    if (work === "narrate" && role.delta.packs?.narrate === undefined)
      role = { ...role, delta: { ...role.delta, packs: { ...role.delta.packs, narrate: true } } }
    if ((work === "product" || work === "polish") && !role.definition.works[work].packs.length)
      role = probeWork(role, work)
  }
  const hatId = role.delta.hat?.kind === "none" ? undefined : (role.hat ?? model.hat)
  const invocation = openHandle(role, storyGrants(work, !!options.sandbox)).prepare(work, {
    model,
    hat: hatId === undefined ? undefined : router.hat(hatId),
    execution:
      options.execution ??
      ((work === "dream" && !options.sandbox) || (work === "lookup" && !router.agents) ? "direct" : undefined),
    codec: options.codec,
    evidence: options.evidence,
  })
  return { invocation, resolved: invocation.effort ? { ...model, effort: invocation.effort } : model }
}
