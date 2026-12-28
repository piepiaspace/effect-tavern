// The agent roles (#380) as the client reads and edits them: what a role lets the player set, read off its definition so
// a card's role is drawn as a built-in one is; its changes as pure edits of an `AgentDelta` (wire.ts `putAgent`); how
// its model answers what it needs; and where a template is worn. The Agent page (agent-settings.tsx), the play sheet,
// the palette and the Templates page draw and write; this file only answers.
import type { Effort } from "@effect-tavern/provider/src/call.ts"
import type { Names } from "@effect-tavern/provider/src/names.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { AgentDelta, ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { ExternalMcpId } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { projectHatForAgent } from "@effect-tavern/runtime/src/hat-projection.ts"
import type { HatId } from "@effect-tavern/runtime/src/ids.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"
import { capOf, type HatConflict, hatConflicts, type HatNote, hatNotes, pairLabel } from "./connections.ts"
import { type Key, t } from "./i18n.ts"
import { cards } from "./library.ts"
import { pairedModel } from "./pairs.ts"

export type Permission = ResolvedAgent["permission"]
export type KnowledgeMode = ResolvedAgent["knowledge"][string]
type Definition = ResolvedAgent["definition"]
type Pack = Definition["capabilities"][number]
export type Feature = Definition["model"]["needs"][number]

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
/** A role's packs, its work and the pages it may carry, as the player reads them; one a card names is said as it is. */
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
export const isBuiltin = (r: ResolvedAgent) => r.definition.id in BUILTIN
export const roleName = (r: ResolvedAgent): string => {
  const own = BUILTIN[r.definition.id]
  return own ? t(own.name) : r.definition.name
}
export const roleAbout = (r: ResolvedAgent): string => {
  const own = BUILTIN[r.definition.id]
  return own ? t(own.about) : r.definition.description
}
/** The card a role came with, by its title (its id once the shelf no longer has it); none for a built-in one. */
export const cardOf = (r: ResolvedAgent): string | undefined => {
  const { id } = r.definition
  if (isBuiltin(r) || !id.startsWith("card:")) return undefined
  const card = id.slice("card:".length, id.lastIndexOf(":"))
  return cards().find((c) => c.id === card)?.title || card
}
/** A role named where nothing beside it says whose it is: two cards may each bring an Arbiter. */
export const roleLabel = (r: ResolvedAgent): string => [roleName(r), cardOf(r)].filter(Boolean).join(" · ")
/** The role whose model this one runs on while it has none of its own; none for the one the rest follow. */
export const followed = (roles: readonly ResolvedAgent[], r: ResolvedAgent) => roleOf(roles, r.definition.follows)
/** The model left to a role, as a menu says it: the role and what it runs on. */
export const followOn = (
  role: ResolvedAgent | undefined,
  providers: readonly Provider[],
  names: Names,
  pair: Pair | null | undefined = role?.model,
): string => {
  const model = pairLabel(providers, pair ?? undefined, names) ?? t("settings.unset")
  return role ? t("agents.followOn", { role: roleName(role), model }) : model
}

// ───────── What a role lets the player set ─────────
const holds = (p: Pack, kind: Pack["capabilities"][number]["kind"]) => p.capabilities.some((c) => c.kind === kind)
const packWith = (r: ResolvedAgent, kind: Pack["capabilities"][number]["kind"]) =>
  r.definition.capabilities.find((p) => holds(p, kind))
/** The packs the player may turn on or off, but the external tools', which are granted one by one. */
export const optionalPacks = (r: ResolvedAgent): readonly Pack[] =>
  r.definition.capabilities.filter((p) => p.enabled !== "required" && !holds(p, "external"))
export const packOn = (r: ResolvedAgent, p: Pack): boolean => r.delta.packs?.[p.id] ?? p.enabled !== "optional"
/** The most requests one piece of a card's work may send with this pack on, as the card declares it; none for a
 *  built-in role's pack, or one that opens no loop. */
export const packSteps = (r: ResolvedAgent, p: Pack): number | undefined => {
  if (isBuiltin(r) || !p.capabilities.length) return undefined
  const steps = Object.values(r.definition.works).flatMap(({ packs, completion }) =>
    packs.includes(p.id) && "exploration" in completion && completion.exploration
      ? [completion.exploration.maxSteps]
      : [],
  )
  return steps.length ? Math.max(...steps) : undefined
}
/** The same over the packs that are on: what the role may send as it stands. */
export const roleSteps = (r: ResolvedAgent): number | undefined =>
  r.definition.capabilities
    .filter((p) => packOn(r, p))
    .map((p) => packSteps(r, p))
    .reduce((a, b) => (a === undefined || (b !== undefined && b > a) ? b : a), undefined)
const tells = (r: ResolvedAgent, kind: "hat" | "additions") =>
  Object.values(r.definition.works).some((w) => w.prompt.parts.some((p) => p.kind === kind))
/** Which settings a role has. One it has no use for is not drawn. */
export const facesOf = (r: ResolvedAgent) => ({
  hat: tells(r, "hat"),
  additions: tells(r, "additions"),
  permission: !!packWith(r, "catalog"),
  external: !!packWith(r, "external"),
})

/** The work a role does that is told anything, in its definition's order; one asked of the decision model is not. */
export const worksOf = (r: ResolvedAgent): readonly string[] =>
  Object.entries(r.definition.works).flatMap(([id, w]) => (w.prompt.parts.length ? [id] : []))

// ───────── What its model answers ─────────
/** Whether a work runs as a loop: it may, and a pack it reads with is on. */
const explores = (r: ResolvedAgent, w: Definition["works"][string]): boolean =>
  "exploration" in w.completion &&
  !!w.completion.exploration &&
  r.definition.capabilities.some((p) => w.packs.includes(p.id) && packOn(r, p))
export interface Demand {
  readonly feature: Feature
  readonly needed: boolean
  /** Undefined: the role runs on no model the providers list. */
  readonly met: boolean | undefined
}
/** Each feature a role needs or prefers, against the model it runs on. Its own reading of `structured`: a model held to
 *  the schema by its wire or by a tool answers it, plain JSON does not. */
export const demandsOf = (providers: readonly Provider[], r: ResolvedAgent): Demand[] => {
  const on = pairedModel(providers, r.model)
  const met = (feature: Feature) =>
    on && (feature === "structured" ? capOf(on.p, on.m, "structured") !== "json" : capOf(on.p, on.m, feature))
  const { model, works, capabilities } = r.definition
  const asked = Object.values(works).map((w) => w.demands)
  // prose that looks things up as it is written needs tool calls; any other work is then answered in one request
  const writes = Object.values(works).some((w) => w.completion.kind === "prose" && explores(r, w))
  const needs = new Set<Feature>([
    ...model.needs,
    ...(writes ? (["tools"] as const) : []),
    ...asked.flatMap((d) => d?.needs ?? []),
  ])
  const probes = capabilities.some((p) => p.enabled === "optional" && !holds(p, "external") && packOn(r, p))
  const wants: Feature[] = [...(probes ? (["tools"] as const) : []), ...model.prefers]
  const prefers = new Set([...wants, ...asked.flatMap((d) => d?.prefers ?? [])].filter((f) => !needs.has(f)))
  return [
    ...[...needs].map((feature) => ({ feature, needed: true, met: met(feature) })),
    ...[...prefers].map((feature) => ({ feature, needed: false, met: met(feature) })),
  ]
}

// ───────── Edits ─────────
type Edit = (d: AgentDelta) => AgentDelta
/** A field set, or taken out when it says nothing. */
const set =
  <K extends keyof AgentDelta>(key: K, value: AgentDelta[K] | undefined): Edit =>
  (d) => {
    const { [key]: _, ...rest } = d
    return value === undefined ? (key in d ? rest : d) : { ...rest, [key]: value }
  }
const filled = <T extends object>(o: T): T | undefined => (Object.keys(o).length ? o : undefined)

/** Its own model, or (undefined) back to the one it follows. */
export const withModel = (pair: Pair | undefined) => set("model", pair)
export const withHat = (id: HatId | undefined) => set("hat", id)
export const withEffort = (effort: Effort | undefined) => set("effort", effort)
export const withPermission = (r: ResolvedAgent, permission: Permission) =>
  set("permission", permission === r.definition.permission ? undefined : permission)
export const withPack =
  (pack: Pack, on: boolean): Edit =>
  (d) => {
    const { [pack.id]: _, ...rest } = d.packs ?? {}
    return set("packs", filled(on === (pack.enabled !== "optional") ? rest : { ...rest, [pack.id]: on }))(d)
  }
export const withKnowledge =
  (r: ResolvedAgent, id: string, mode: KnowledgeMode): Edit =>
  (d) => {
    const { [id]: _, ...rest } = d.knowledge ?? {}
    const own = r.definition.knowledge.find((k) => k.id === id)?.defaultMode
    return set("knowledge", filled(mode === own ? rest : { ...rest, [id]: mode }))(d)
  }
/** What the player adds to a role's instructions; blank adds nothing. */
export const withAdditions = (text: string) => set("userAdditions", text.trim() ? text : undefined)
/** Tools of one server granted or taken back; a server left with none leaves the list. */
export const withGrant =
  (serverId: ExternalMcpId, tools: readonly string[], on: boolean): Edit =>
  (d) => {
    const all = d.externalMcp ?? []
    const kept = (all.find((m) => m.serverId === serverId)?.tools ?? []).filter((x) => !tools.includes(x))
    const next = on ? [...kept, ...tools] : kept
    const rest = all.filter((m) => m.serverId !== serverId)
    const list = next.length ? [...rest, { serverId, tools: next }] : rest
    return set("externalMcp", list.length ? list : undefined)(d)
  }
/** Everything the player changed but the model it runs on. */
export const reset: Edit = (d) => (d.model ? { model: d.model } : {})
/** Whether a control of the role stands off its default: a change that says what the default says is none. */
export const isChanged = (r: ResolvedAgent): boolean =>
  !!(r.hat || r.effort || r.userAdditions?.trim() || r.externalMcp.length) ||
  r.permission !== r.definition.permission ||
  r.definition.capabilities.some((p) => packOn(r, p) !== (p.enabled !== "optional")) ||
  r.definition.knowledge.some((k) => r.knowledge[k.id] !== k.defaultMode)

// ───────── Templates on roles ─────────
const proseOf = (r: ResolvedAgent) => Object.values(r.definition.works).find((w) => w.completion.kind === "prose")
/** The template as the role's prose sends it: written between tool calls, without its delivery and its ending prefill. */
const narrated = (r: ResolvedAgent, hat: Hat): Hat => {
  const prose = proseOf(r)
  return (prose && explores(r, prose) && projectHatForAgent(hat).hat) || hat
}
/** The roles that wear a template at all, and those wearing this one. */
export const hatRoles = (roles: readonly ResolvedAgent[]) => roles.filter((r) => facesOf(r).hat)
export const wearing = (roles: readonly ResolvedAgent[], hatId: string) => roles.filter((r) => r.hat === hatId)
/** What a role's template meets on the model it runs on. */
export const roleConflicts = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  r: ResolvedAgent,
): HatConflict[] => {
  const hat = hats.find((h) => h.id === r.hat)
  if (!hat) return []
  const review = hatConflicts(providers, [hat], r.model, hat.id, "review")
  if (!proseOf(r)) return review
  // the narrator sends both parts: its narration's own, and the revision's
  return [...new Set([...hatConflicts(providers, [narrated(r, hat)], r.model, hat.id), ...review])]
}
/** A template's conflicts while it is edited: its own, and those on every role wearing it. */
export const templateConflicts = (
  providers: readonly Provider[],
  roles: readonly ResolvedAgent[],
  hat: Hat,
): HatConflict[] => [
  ...new Set([
    ...hatConflicts([], [hat], undefined, hat.id),
    ...wearing(roles, hat.id).flatMap((r) => roleConflicts(providers, [hat], r)),
  ]),
]
/** What a template does on the narrator's model, worn there. */
export const notesOn = (
  providers: readonly Provider[],
  roles: readonly ResolvedAgent[],
  hat: Hat | undefined,
): HatNote[] => {
  const narrator = roleOf(roles, NARRATOR)
  return hat && narrator ? hatNotes(providers, [narrated(narrator, hat)], narrator.model, hat.id) : []
}
