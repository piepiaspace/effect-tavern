// The agent roles (#380) as the client reads and edits them. A role does several tasks (its `works`), and each has its
// own model, effort, template and additions; what the role may read and use is the role's. So a setting is read of a
// role and a task and written as a pure edit (agent-wire.ts `putAgent`), read off the definition so that a card's role is
// drawn as a built-in one is. Also here: how a task's model answers what it needs, where a template is worn, and whose
// task each stage of a turn is. The Agent page (agent-settings.tsx), the play sheet, the palette, the reader's failures
// and the Templates page draw and write; this file only answers.
import type { Effort } from "@effect-tavern/provider/src/call.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import {
  type AgentDelta,
  agentIdOf,
  assignModel,
  capabilitiesFor,
  editWorks,
  fillModel,
  isBuiltinRole,
  isCardRole,
  isShippedCompanion,
  languageWorks,
  normalizeDelta,
  type ResolvedAgent,
  resolveWork,
  type WorkContract,
  type WorkDelta,
} from "@effect-tavern/runtime/src/agents/index.ts"
import type { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { projectHatForAgent } from "@effect-tavern/runtime/src/hat-projection.ts"
import type { HatId } from "@effect-tavern/runtime/src/ids.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"
import { capOf, type HatConflict, hatConflicts, type HatNote, hatNotes } from "./connections.ts"
import { type Key, t } from "./i18n.ts"
import { cards } from "./library.ts"
import { pairedModel, stalePair } from "./pairs.ts"

export type KnowledgeMode = ResolvedAgent["knowledge"][string]
type Pack = ResolvedAgent["definition"]["capabilities"][number]
export type Feature = NonNullable<NonNullable<WorkContract["demands"]>["needs"]>[number]
/** A role's task: what a model, an effort, a template and additions are set on. */
export interface RoleTask {
  readonly role: ResolvedAgent
  readonly work: string
}

export const NARRATOR = "builtin:narrator"
export const WORLDKEEPER = "builtin:worldkeeper"
export const AUTHOR = "builtin:author"
export const SWEEP = "builtin:sweep"
/** The built-in roles' names and work in the player's language; a card's role is named by the card. */
export const BUILTIN: Record<string, { readonly name: Key; readonly about: Key }> = {
  [NARRATOR]: { name: "agents.narrator", about: "agents.narratorAbout" },
  [WORLDKEEPER]: { name: "agents.worldkeeper", about: "agents.worldkeeperAbout" },
  [AUTHOR]: { name: "agents.author", about: "agents.authorAbout" },
  [SWEEP]: { name: "agents.sweep", about: "agents.sweepAbout" },
}
/** The roles that ship beside the built-in ones and do nothing until the player sets one up. */
export const COMPANIONS: typeof BUILTIN = {
  "companion:illustrator": { name: "agents.illustrator", about: "agents.illustratorAbout" },
  "companion:voice": { name: "agents.voice", about: "agents.voiceAbout" },
}
const HOUSE = { ...BUILTIN, ...COMPANIONS }
/** A role's packs, its tasks and the pages it may carry, as the player reads them; one a card names is said as it is. */
export const PACKS: Record<string, Key> = {
  narrate: "agents.pack.narrate",
  recall: "agents.pack.recall",
  settlement: "agents.pack.settlement",
  memory: "agents.pack.memory",
  revision: "agents.pack.revision",
  inspect: "agents.pack.inspect",
  workshop: "agents.pack.workshop",
}
export const WORKS: Record<string, Key> = {
  narrate: "agents.does.narrate",
  polish: "agents.does.polish",
  lookup: "agents.does.lookup",
  record: "agents.does.record",
  dreamPick: "agents.does.dreamPick",
  dream: "agents.does.dream",
  product: "agents.does.product",
  chat: "agents.does.chat",
  compile: "agents.does.compile",
  sort: "agents.does.sort",
  review: "agents.does.review",
  title: "agents.does.title",
  motifs: "agents.does.motifs",
  media: "agents.does.media",
}
export const KNOWLEDGE: Record<string, Key> = {
  "handbook/codemode-and-mcp": "agents.page.codemode",
  "handbook/config-and-writes": "agents.page.config",
  "handbook/context-engine": "agents.page.context",
  "handbook/diagnostics": "agents.page.diagnostics",
  "handbook/models-and-hats": "agents.page.models",
  "handbook/runtime": "agents.page.runtime",
  "handbook/storage": "agents.page.storage",
  "skill/card-author": "agents.page.cardAuthor",
}
export const roleOf = (roles: readonly ResolvedAgent[], id: string | undefined) =>
  roles.find((r) => r.definition.id === id)
/** The roles the tavern itself runs on: what a verb over "every task" means. A companion or a card's role is set up on
 *  its own page. */
export const builtinRoles = (roles: readonly ResolvedAgent[]) => roles.filter(isBuiltinRole)
export const roleName = (r: ResolvedAgent): string => {
  const own = HOUSE[r.definition.id]
  return own ? t(own.name) : r.definition.name
}
export const roleAbout = (r: ResolvedAgent): string => {
  const own = HOUSE[r.definition.id]
  return own ? t(own.about) : r.definition.description
}
/** The card a role came with, by its title (its id once the shelf no longer has it); none for one that ships. */
export const cardOf = (r: ResolvedAgent): string | undefined => {
  const { id } = r.definition
  if (!id.startsWith("card:")) return undefined
  const card = id.slice("card:".length, id.lastIndexOf(":"))
  return cards().find((c) => c.id === card)?.title || card
}
/** A role named where nothing beside it says whose it is: two cards may each bring an Arbiter. */
const roleLabel = (r: ResolvedAgent): string => [roleName(r), cardOf(r)].filter(Boolean).join(" · ")
/** One of these tables' names for an id; an id it lacks is said as it is. */
export const known = (table: Record<string, Key>, id: string) => (Object.hasOwn(table, id) ? t(table[id]) : id)
export const workName = (work: string): string => known(WORKS, work)
/** The tasks of a role a language model does; one asked of the decision model has nothing to set. */
export const worksOf = (r: ResolvedAgent): readonly string[] => languageWorks(r.definition)
/** A task named where nothing beside it says whose it is; a role of one task is its own name. */
export const taskLabel = ({ role, work }: RoleTask): string =>
  worksOf(role).length > 1 ? `${roleLabel(role)} · ${workName(work)}` : roleLabel(role)
/** What the player set on a task; nothing for a role or a task there is not. */
export const settingsOf = (role: ResolvedAgent | undefined, work: string): WorkDelta =>
  role && Object.hasOwn(role.definition.works, work) ? resolveWork(role, work).settings : {}

// ───────── What a role lets the player set ─────────
/** The packs the player may turn on or off; required packs stay always on. */
export const optionalPacks = (r: ResolvedAgent): readonly Pack[] =>
  r.definition.capabilities.filter((p) => p.enabled !== "required")
/** The packs that hold a tool of the harness's own, always on or not; what a server's tools come through is no such pack. */
export const builtinPacks = (r: ResolvedAgent): readonly Pack[] =>
  r.definition.capabilities.filter((p) => p.capabilities.some((c) => c.kind !== "external"))
export const packOn = (r: ResolvedAgent, p: Pack): boolean =>
  p.enabled === "required" || (r.delta.packs?.[p.id] ?? p.enabled !== "optional")
/** A pack as the player reads it: a card's in the card's own words. The one that reads the story is named by what it
 *  serves, a theater for Worldkeeper and nothing else for a companion. */
export const packName = (r: ResolvedAgent, p: { readonly id: string; readonly label: string }): string => {
  if (isShippedCompanion(r) && p.id === "inspect") return t("agents.pack.reading")
  return isBuiltinRole(r) && Object.hasOwn(PACKS, p.id) ? known(PACKS, p.id) : p.label
}
/** The most requests one piece of a card's work may send with this pack on, as the card declares it; none for a pack of
 *  a role that ships, or one that opens no loop. */
export const packSteps = (r: ResolvedAgent, p: Pack): number | undefined => {
  if (!isCardRole(r) || !p.capabilities.length) return undefined
  const steps = Object.values(r.definition.works).flatMap(({ packs, completion }) =>
    packs.includes(p.id) && "exploration" in completion && completion.exploration
      ? [completion.exploration.maxSteps]
      : [],
  )
  return steps.length ? Math.max(...steps) : undefined
}
/** Whether servers' tools can be given to a role. */
export const takesExternal = (r: ResolvedAgent): boolean =>
  r.definition.capabilities.some((p) => p.capabilities.some((c) => c.kind === "external"))
/** Whether a task has a place in its prompt for a template, or for what the player adds. */
export const facesOf = ({ role, work }: RoleTask) => {
  const { parts } = resolveWork(role, work).contract.prompt
  return { hat: parts.some((p) => p.kind === "hat"), additions: parts.some((p) => p.kind === "additions") }
}

// ───────── What a task's model answers ─────────
/** Whether a task runs as a loop: it may, and something it reads with is on. */
const loops = ({ role, work }: RoleTask): boolean => {
  const { contract } = resolveWork(role, work)
  const { completion } = contract
  return "exploration" in completion && !!completion.exploration && capabilitiesFor(role, contract).size > 0
}
export interface Demand {
  readonly feature: Feature
  readonly needed: boolean
  /** Undefined: the task runs on no model the providers list. */
  readonly met: boolean | undefined
}
/** Each feature a task needs or prefers, against the model it runs on. Its own reading of `structured`: a model held to
 *  the schema by its wire or by a tool answers it, plain JSON does not. */
export const demandsOf = (providers: readonly Provider[], task: RoleTask): Demand[] => {
  const { contract, settings } = resolveWork(task.role, task.work)
  const on = pairedModel(providers, settings.model)
  const met = (feature: Feature) =>
    on && (feature === "structured" ? capOf(on.p, on.m, "structured") !== "json" : capOf(on.p, on.m, feature))
  // prose that looks things up as it is written needs tool calls; any other task is then answered in one request
  const looks = loops(task) ? (["tools"] as const) : []
  const prose = contract.completion.kind === "prose"
  const needs = new Set<Feature>([...(contract.demands?.needs ?? []), ...(prose ? looks : [])])
  const prefers = new Set<Feature>([...looks, ...(contract.demands?.prefers ?? [])].filter((f) => !needs.has(f)))
  return [
    ...[...needs].map((feature) => ({ feature, needed: true, met: met(feature) })),
    ...[...prefers].map((feature) => ({ feature, needed: false, met: met(feature) })),
  ]
}
/** Whether a task cannot run as it is set: its model gone or short of what it needs, or its template refused there. A
 *  task with no model is not at fault; it is not set up (`modelsOf`). */
export const isFaulty = (providers: readonly Provider[], hats: readonly Hat[], task: RoleTask): boolean =>
  !!stalePair(providers, settingsOf(task.role, task.work).model) ||
  demandsOf(providers, task).some((d) => d.needed && d.met === false) ||
  taskConflicts(providers, hats, task).length > 0
/** The models a role's tasks run on: each once, and how many tasks have none. */
export const modelsOf = (role: ResolvedAgent): { readonly models: readonly Pair[]; readonly unset: number } => {
  const each = worksOf(role).map((work) => settingsOf(role, work).model)
  const set = each.filter((m) => m !== undefined)
  return {
    models: set.filter((m, i) => set.findIndex((x) => sameValue(x, m)) === i),
    unset: each.length - set.length,
  }
}

/** The roles whose work is a turn's media, in this card's stories: those that ship, and the card's own. */
export const mediaRoles = (roles: readonly ResolvedAgent[], cardId: string | undefined): readonly ResolvedAgent[] =>
  roles.filter(
    (r) =>
      Object.hasOwn(r.definition.works, "media") &&
      (!isCardRole(r) || (cardId !== undefined && r.definition.id.startsWith(`card:${cardId}:`))),
  )
/** What such a role still wants before it can make anything: a model to do it on, a server's tool to make it with. */
export const mediaLack = (r: ResolvedAgent): "model" | "tool" | undefined =>
  !settingsOf(r, "media").model ? "model" : r.externalMcp.length ? undefined : "tool"
/** Who of them can make a turn's media now. */
export const mediaMakers = (roles: readonly ResolvedAgent[], cardId: string | undefined): readonly ResolvedAgent[] =>
  mediaRoles(roles, cardId).filter((r) => !mediaLack(r))

// ───────── Edits ─────────
/** A role's settings as an edit leaves them. */
export type Edit = (role: ResolvedAgent) => AgentDelta
const set =
  <K extends keyof WorkDelta>(work: string, key: K, value: WorkDelta[K] | undefined): Edit =>
  (role) =>
    // an undefined setting leaves no key behind (delta.ts `normalizeDelta`)
    editWorks(role, (settings) => ({ ...settings, [key]: value }), [work])

/** A task's own model, or (undefined) none. */
export const withModel = (work: string, pair: Pair | undefined) => set(work, "model", pair)
export const withHat = (work: string, id: HatId | undefined) => set(work, "hat", id)
export const withEffort = (work: string, effort: Effort | undefined) => set(work, "effort", effort)
/** What the player adds to a task's instructions; blank adds nothing. */
export const withAdditions = (work: string, text: string) => set(work, "userAdditions", text.trim() ? text : undefined)
export const withPack =
  (pack: Pack, on: boolean): Edit =>
  ({ delta }) => {
    const { [pack.id]: _, ...rest } = delta.packs ?? {}
    return normalizeDelta({
      ...delta,
      packs: on === (pack.enabled !== "optional") ? rest : { ...rest, [pack.id]: on },
    })
  }
export const withKnowledge =
  (id: string, mode: KnowledgeMode): Edit =>
  ({ definition, delta }) => {
    const { [id]: _, ...rest } = delta.knowledge ?? {}
    const own = definition.knowledge.find((k) => k.id === id)?.defaultMode
    return normalizeDelta({ ...delta, knowledge: mode === own ? rest : { ...rest, [id]: mode } })
  }
/** Tools of one server granted or taken back; a server left with none leaves the list. */
export const withGrant =
  (serverId: ExternalMcpId, tools: readonly string[], on: boolean): Edit =>
  ({ delta }) => {
    const all = delta.externalMcp ?? []
    const kept = (all.find((m) => m.serverId === serverId)?.tools ?? []).filter((x) => !tools.includes(x))
    const next = on ? [...kept, ...tools] : kept
    const rest = all.filter((m) => m.serverId !== serverId)
    return normalizeDelta({ ...delta, externalMcp: next.length ? [...rest, { serverId, tools: next }] : rest })
  }
const modelOnly = ({ model }: WorkDelta): WorkDelta => (model ? { model } : {})
/** Everything the player changed on a task but the model it runs on. */
export const resetWork =
  (work: string): Edit =>
  (role) =>
    editWorks(role, modelOnly, [work])
/** Everything the player changed on a role, all its tasks, but the models they run on. */
export const resetRole: Edit = (role) => {
  const { works } = editWorks(role, modelOnly)
  return works ? { works } : {}
}
/** One model over many tasks: to those that have none, or to every one. A plain write that nothing remembers. */
export type ModelVerb = "fill" | "assign"
export const withModels = (verb: ModelVerb, pair: Pair): Edit => {
  const write = (verb === "fill" ? fillModel : assignModel)(pair)
  return (role) => editWorks(role, write)
}
/** How many of the roles' tasks the verb would change. */
export const reachOf = (roles: readonly ResolvedAgent[], verb: ModelVerb, pair: Pair | undefined): number =>
  roles
    .flatMap((role) => worksOf(role).map((work) => settingsOf(role, work).model))
    .filter((model) => !model || (verb === "assign" && !!pair && !sameValue(model, pair))).length

/** Whether a control of a task stands off its default. */
export const isWorkChanged = ({ role, work }: RoleTask): boolean => {
  const { hat, effort, userAdditions } = settingsOf(role, work)
  return !!(hat || effort || userAdditions?.trim())
}
/** Whether any control of the role does: a change that says what the default says is none. */
export const isChanged = (role: ResolvedAgent): boolean =>
  worksOf(role).some((work) => isWorkChanged({ role, work })) ||
  role.externalMcp.length > 0 ||
  optionalPacks(role).some((p) => packOn(role, p) !== (p.enabled !== "optional")) ||
  role.definition.knowledge.some((k) => role.knowledge[k.id] !== k.defaultMode)

// ───────── Templates on tasks ─────────
/** The template as the task sends it: in a loop, without its delivery and its ending prefill. */
const sent = (task: RoleTask, hat: Hat): Hat => (loops(task) && projectHatForAgent(hat).hat) || hat
/** Every task that wears a template at all, and those wearing this one. */
export const hatTasks = (roles: readonly ResolvedAgent[]): readonly RoleTask[] =>
  roles.flatMap((role) =>
    worksOf(role)
      .map((work) => ({ role, work }))
      .filter((task) => facesOf(task).hat),
  )
export const wearing = (roles: readonly ResolvedAgent[], hatId: string): readonly RoleTask[] =>
  hatTasks(roles).filter(({ role, work }) => settingsOf(role, work).hat === hatId)
/** What a task's template meets on the model it runs on, in the part of it the task sends. */
export const taskConflicts = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  task: RoleTask,
): readonly HatConflict[] => {
  const { contract, settings } = resolveWork(task.role, task.work)
  const hat = hats.find((h) => h.id === settings.hat)
  if (!hat) return []
  const narrates = contract.prompt.parts.some((p) => p.kind === "hat" && p.slot !== "review.head")
  return hatConflicts(providers, [sent(task, hat)], settings.model, hat.id, narrates ? "narrate" : "review")
}
/** A template's conflicts while it is edited: its own, and those on every task wearing it. */
export const templateConflicts = (
  providers: readonly Provider[],
  roles: readonly ResolvedAgent[],
  hat: Hat,
): HatConflict[] => [
  ...new Set([
    ...hatConflicts([], [hat], undefined, hat.id),
    ...wearing(roles, hat.id).flatMap((task) => taskConflicts(providers, [hat], task)),
  ]),
]
/** What a template does on the narration's model, worn there. */
export const notesOn = (
  providers: readonly Provider[],
  roles: readonly ResolvedAgent[],
  hat: Hat | undefined,
): HatNote[] => {
  const role = roleOf(roles, NARRATOR)
  if (!hat || !role) return []
  const task = { role, work: "narrate" }
  return hatNotes(providers, [sent(task, hat)], settingsOf(role, task.work).model, hat.id)
}

// ───────── Whose task a stage of a turn is ─────────
/** Where a task's settings are: what a link to them carries. */
export interface TaskRef {
  readonly agent: string
  readonly work: string
}
const STAGE_TASKS = {
  narrate: { agent: NARRATOR, work: "narrate" },
  passage: { agent: NARRATOR, work: "narrate" },
  polish: { agent: NARRATOR, work: "polish" },
  lookup: { agent: WORLDKEEPER, work: "lookup" },
  record: { agent: WORLDKEEPER, work: "record" },
  theater: { agent: WORLDKEEPER, work: "product" },
  dream: { agent: WORLDKEEPER, work: "dream" },
  offstage: { agent: SWEEP, work: "motifs" },
} as const satisfies Record<string, TaskRef>
/** The built-in task that does a stage. */
export const stageTask = (stage: string | undefined): TaskRef =>
  STAGE_TASKS[stage && Object.hasOwn(STAGE_TASKS, stage) ? (stage as keyof typeof STAGE_TASKS) : "narrate"]
/** The task that writes a theater: its card's companion when it names one, else the built-in one. */
export const theaterTask = (theater: { readonly agentRef?: string }, cardId: string | undefined): TaskRef =>
  theater.agentRef ? { agent: agentIdOf(theater.agentRef, cardId), work: "product" } : STAGE_TASKS.theater
/** Whether a task has no model to run on. False while the roles are not read yet, and for one there is not. */
export const lacksModel = (roles: readonly ResolvedAgent[], { agent, work }: TaskRef): boolean => {
  const role = roleOf(roles, agent)
  return !!role && worksOf(role).includes(work) && !settingsOf(role, work).model
}
