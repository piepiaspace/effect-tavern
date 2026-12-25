// The pure half of the providers cluster: what the settings page
// computes over a Provider before a write, with no state and no wire. A provider's model list against the service's
// listing (the format rule: a listed model on another endpoint takes the listing's format unless the player set one),
// one entry's format and capabilities, the request drawer's draft and its way back, and the routing pairs as the menus
// encode them. models.tsx, providers.tsx, routing-settings.tsx and settings.tsx draw and write; this file only answers.
import type { CacheMode } from "@effect-tavern/provider/src/cache.ts"
import { DEFAULTS, type Capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import type { ModelEntry, Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { isToolName } from "@effect-tavern/provider/src/deliver.ts"
import {
  hatEntryActive,
  hatHasReasoning,
  hatHasToolHandshake,
  hatWraps,
  type Hat,
} from "@effect-tavern/runtime/src/fragment.ts"
import { type Key, t } from "./i18n.ts"
import type { HatId } from "@effect-tavern/runtime/src/ids.ts"
import { APP_DEFAULT_RECENT_TOKENS, type WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import { identify, type Names } from "@effect-tavern/provider/src/names.ts"
import { modelRows } from "./model-name.ts"
import { pairedModel, stalePair } from "./pairs.ts"
import type { Pair, Routing } from "@effect-tavern/runtime/src/session.ts"
import {
  BACKGROUND_STAGES,
  inBackground,
  stageHat,
  stagePair,
  WRITING_STAGES,
  type RouteStage,
} from "@effect-tavern/runtime/src/stage-route.ts"
/** A hat's name no other hat holds (runtime fragment.ts, the library's `hats.put` holds writes to the same rule). */
export { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import type { Listed } from "./wire.ts"

export const FORMATS: Format[] = ["openai-compatible", "anthropic", "gemini"]
export const HAT_STAGES = ["narrate", "record", "polish"] as const
export type HatStage = (typeof HAT_STAGES)[number]

// ───────── The model list against the listing ─────────
/** Listed models already in the list with no format of their own, which the listing puts on another endpoint. */
export const staleModels = (p: Provider, remote: readonly Listed[]): Listed[] =>
  remote.filter((r) => r.format && p.models.some((m) => m.id === r.id && m.format === undefined))
/** Those models given the listing's format; a format the player set stays. The only place a stored format is corrected. */
export const correctedModels = (p: Provider, remote: readonly Listed[]): Provider => {
  const fix = new Map(staleModels(p, remote).map((r) => [r.id, r.format!]))
  return { ...p, models: p.models.map((m) => (fix.has(m.id) ? { ...m, format: fix.get(m.id)! } : m)) }
}
/** The listing's models added as listed (with the format the listing put them under), after the same correction. */
export const withModels = (p: Provider, remote: readonly Listed[]): Provider => {
  const q = correctedModels(p, remote)
  return {
    ...q,
    models: [
      ...q.models,
      ...remote
        .filter((m) => !p.models.some((x) => x.id === m.id))
        .map(({ id, format }) => ({ id, ...(format && { format }) })),
    ],
  }
}
export const withoutModels = (p: Provider, ids: readonly string[]): Provider => ({
  ...p,
  models: p.models.filter((m) => !ids.includes(m.id)),
})

// ───────── One entry ─────────
export const formatOf = (p: Provider, m: ModelEntry): Format => m.format ?? p.defaultFormat
/** A capability: the entry's override, else its format's default. */
export const capOf = <K extends keyof Capabilities>(p: Provider, m: ModelEntry, k: K): Capabilities[K] =>
  (m.capabilities?.[k] as Capabilities[K] | undefined) ?? DEFAULTS[formatOf(p, m)][k]
/** Sets one capability override, omitting it (and `capabilities` when empty) when equal to the format's default. */
export const withCapability = <K extends keyof Capabilities>(
  p: Provider,
  m: ModelEntry,
  k: K,
  v: Capabilities[K],
): ModelEntry => {
  const { [k]: _, ...caps } = m.capabilities ?? {}
  const next = v === DEFAULTS[formatOf(p, m)][k] ? caps : { ...caps, [k]: v }
  const { capabilities: _c, ...rest } = m
  return Object.keys(next).length ? { ...rest, capabilities: next } : rest
}
/** Whether any compatibility control shown in ModelDialog differs from the model's format default. */
export const hasCompatOverrides = (p: Provider, m: ModelEntry): boolean => {
  const def = DEFAULTS[formatOf(p, m)]
  return (
    capOf(p, m, "prefill") !== def.prefill ||
    capOf(p, m, "reasoningBack") !== def.reasoningBack ||
    capOf(p, m, "structured") !== def.structured
  )
}
/** The delivery picked: auto and force keep the tool's wording and the wrap (orthogonal to the choice); text drops
 *  them with `toolChoice`, as `normalizeHatDelivery` would. */
export const withDeliver = (h: Hat, choice: "text" | NonNullable<Hat["toolChoice"]>): Hat => {
  const { deliver: _, toolChoice: __, tool, wrap, ...rest } = h
  return choice === "text"
    ? rest
    : { ...rest, deliver: "tool", toolChoice: choice, ...(tool && { tool }), ...(wrap && { wrap }) }
}
/** One field of the delivery tool as typed (the name trimmed); a blank field is dropped (the default or the ask
 *  applies), and an empty `tool` with it. */
export const withTool = (h: Hat, field: keyof NonNullable<Hat["tool"]>, raw: string): Hat => {
  const v = field === "name" ? raw.trim() : raw
  const { [field]: _, ...kept } = h.tool ?? {}
  const next = v.trim() ? { ...kept, [field]: v } : kept
  const { tool: _t, ...rest } = h
  return Object.keys(next).length ? { ...rest, tool: next } : rest
}
/** The wrap switched (tool delivery only: under text there is no tool to wrap into). */
export const withWrap = (h: Hat, on: boolean): Hat => {
  const { wrap: _, ...rest } = h
  return on && h.deliver === "tool" ? { ...rest, wrap: true } : rest
}
/** Whether a typed delivery tool name can be sent: blank (the default, `narrative`) or one every vendor accepts. */
export const toolNameOk = (raw: string): boolean => !raw.trim() || isToolName(raw.trim())
export type HatConflict = "prefill" | "deliver_prefill" | "deliver_tools" | "handshake_tools" | "reasoning_unsigned"
/** What a template does that the player should know and that is no fault (a conflict is one: the request fails or
 *  loses part of itself). `wrap`: the wrap's facts (native tools, no prefix cache, a capped description may be
 *  refused); `gemini_unstreamed`: a tool-delivered reply on a gemini-format connection arrives whole, not streamed. */
export type HatNote = "wrap" | "gemini_unstreamed"
/** Whether a Hat tool handshake's `toolInput` text is blank (defaulting to `{}`) or a valid JSON object. */
export const validToolInput = (raw: string): boolean => {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
  } catch {
    return false
  }
}
/** Whether a pair's model can call tools; a pair not found counts as able. */
export const takesTools = (providers: readonly Provider[], pair: Pair | undefined): boolean => {
  const on = pairedModel(providers, pair)
  return !on || capOf(on.p, on.m, "tools")
}
/** Conflicts between the slots a stage uses and its paired model connection. */
export const hatConflicts = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  pair: Pair | undefined,
  hatId: string | undefined,
  stage: HatStage = "narrate",
): HatConflict[] => {
  if (!hatId) return []
  const h = hats.find((x) => x.id === hatId)
  if (!h) return []
  const on = pairedModel(providers, pair)
  const noTools = !takesTools(providers, pair)
  const anthropic = on && formatOf(on.p, on.m) === "anthropic"
  const unsigned = anthropic && hatHasReasoning(h, stage === "narrate" ? "narrate" : "review")
  if (stage !== "narrate") {
    const out: HatConflict[] = noTools && hatHasToolHandshake(h, "review") ? ["handshake_tools"] : []
    return unsigned ? [...out, "reasoning_unsigned"] : out
  }
  const endsInAssistant = h.narrate?.tail?.filter(hatEntryActive).at(-1)?.role === "assistant"
  const out: HatConflict[] = []
  if (h.deliver === "tool") {
    if (endsInAssistant) out.push("deliver_prefill")
    if (noTools) out.push("deliver_tools")
  } else if (on && !capOf(on.p, on.m, "prefill")) {
    // on anthropic a reasoning-only assistant is not sent (provider wire), so it ends nothing
    const sent = h.narrate?.tail?.filter(
      (e) => hatEntryActive(e) && !(anthropic && e.role === "assistant" && !e.text.trim()),
    )
    if (sent?.at(-1)?.role === "assistant") out.push("prefill")
  }
  if (noTools && hatHasToolHandshake(h, "narrate")) out.push("handshake_tools")
  if (unsigned) out.push("reasoning_unsigned")
  return out
}
/** Where `hatId` is currently mounted in `route` (`stageHats` only applies while `route.stages` is enabled). */
export const hatMounts = (
  route: Routing,
  hatId: string,
): { main: boolean; secondary: boolean; stages: HatStage[] } => ({
  main: route.hat === hatId,
  secondary: route.secondaryHat === hatId,
  stages: route.stages ? HAT_STAGES.filter((s) => route.stageHats?.[s] === hatId) : [],
})
export const toggleMainHat = (route: Routing, hatId: HatId): Routing =>
  withMainHat(route.hat === hatId ? undefined : hatId)(route)
export const toggleSecondaryHat = (route: Routing, hatId: HatId): Routing =>
  withSecondaryHat(route.secondaryHat === hatId ? "" : hatId)(route)
export const toggleStageHat = (route: Routing, stage: HatStage, hatId: HatId): Routing => {
  const active = !!route.stages && route.stageHats?.[stage] === hatId
  const { [stage]: _, ...restHats } = route.stageHats ?? {}
  const nextHats = active ? restHats : { ...restHats, [stage]: hatId }
  const { stageHats: _sh, ...base } = route
  const withStages = active ? base : { ...base, stages: base.stages ?? {} }
  return Object.keys(nextHats).length ? { ...withStages, stageHats: nextHats } : withStages
}
/** Include intrinsic delivery conflicts while editing an unmounted template. */
export const hatTemplateConflicts = (
  providers: readonly Provider[],
  route: Routing,
  hat: Hat,
  stages: readonly HatStage[] = HAT_STAGES,
): HatConflict[] => {
  const conflicts = new Set(hatConflicts([], [hat], undefined, hat.id))
  for (const stage of stages) {
    if (stageHat(route, stage) !== hat.id) continue
    for (const conflict of hatConflicts(providers, [hat], stagePair(route, stage), hat.id, stage))
      conflicts.add(conflict)
  }
  return [...conflicts]
}
/** A template's notes on one stage's connection: the wrap's facts wherever it wraps and, under tool delivery, a
 *  gemini-format connection's unstreamed reply. Only narrate delivers through the tool; review stages have none. */
export const hatNotes = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  pair: Pair | undefined,
  hatId: string | undefined,
  stage: HatStage = "narrate",
): HatNote[] => {
  const h = hatId ? hats.find((x) => x.id === hatId) : undefined
  if (!h || stage !== "narrate" || h.deliver !== "tool") return []
  const on = pairedModel(providers, pair)
  const gemini = on && formatOf(on.p, on.m) === "gemini"
  return [...(hatWraps(h) ? (["wrap"] as const) : []), ...(gemini ? (["gemini_unstreamed"] as const) : [])]
}
/** The notes while editing a template: those of narrate's connection when it is mounted there, without the wrap's
 *  facts, which the editor already says once as its switch's explanation. */
export const hatTemplateNotes = (providers: readonly Provider[], route: Routing, hat: Hat): HatNote[] =>
  stageHat(route, "narrate") === hat.id
    ? hatNotes(providers, [hat], stagePair(route, "narrate"), hat.id).filter((n) => n !== "wrap")
    : []
/** The entry with one key set, or removed when the value is undefined. */
export const without = <K extends Exclude<keyof ModelEntry, "id">>(
  m: ModelEntry,
  k: K,
  v: ModelEntry[K] | undefined,
): ModelEntry => {
  const { [k]: _, ...rest } = m
  return (v === undefined ? rest : { ...rest, [k]: v }) as ModelEntry
}

// ───────── The request drawer's draft ─────────
export const proxyMode = (value?: string | false) =>
  value === undefined ? "inherit" : value === false ? "direct" : value === "system" ? "system" : "custom"

export interface Request {
  defaultFormat: Format
  endpoints: Record<Format, { url: string; exactPrefix: boolean }>
  cache: CacheMode
  proxy: ReturnType<typeof proxyMode>
  proxyUrl: string
  headers: [string, string][]
}
export const requestOf = (p: Provider): Request => ({
  defaultFormat: p.defaultFormat,
  endpoints: Object.fromEntries(
    FORMATS.map((f) => [f, { url: p.endpoints[f]?.url ?? "", exactPrefix: !!p.endpoints[f]?.exactPrefix }]),
  ) as Request["endpoints"],
  cache: p.cache ?? "5m",
  proxy: proxyMode(p.proxy),
  proxyUrl: typeof p.proxy === "string" && p.proxy !== "system" ? p.proxy : "",
  headers: Object.entries(p.headers ?? {}),
})
/** The draft written back: URLs trimmed and empty ones dropped, defaults (exactPrefix off, 5m, the inherited proxy, no
 *  headers) left out, a custom proxy with no URL inherits the install default, headers with an empty name dropped. */
export const applied = (p: Provider, r: Request): Provider => {
  const headers = Object.fromEntries(r.headers.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]))
  const { cache: _c, proxy: _p, headers: _h, ...rest } = p
  return {
    ...rest,
    defaultFormat: r.defaultFormat,
    endpoints: Object.fromEntries(
      FORMATS.filter((f) => r.endpoints[f].url.trim()).map((f) => [
        f,
        { url: r.endpoints[f].url.trim(), ...(r.endpoints[f].exactPrefix && { exactPrefix: true }) },
      ]),
    ),
    ...(r.cache !== "5m" && { cache: r.cache }),
    ...(r.proxy === "system" && { proxy: "system" }),
    ...(r.proxy === "direct" && { proxy: false as const }),
    ...(r.proxy === "custom" && r.proxyUrl.trim() && { proxy: r.proxyUrl.trim() }),
    ...(Object.keys(headers).length && { headers }),
  }
}

// ───────── Routing pairs ─────────
/** Menu values round-trip opaque provider and model names, including control characters. */
export const pairKey = (p: Pair) => JSON.stringify({ provider: p.provider, model: p.model })
export const pairOf = (key: string): Pair => JSON.parse(key)

// ───────── The routing section (默认模型) ─────────
// What the settings page's 默认模型 section and the reader's play sheet (#223) both draw and write: the menus' options
// and their stale markers, the edits as transforms of a Routing (handed to `putRouting`), what a stage resolves to, and
// the conflicts shown under a card and their words. The stage tables hold keys; the caller draws them with `t()`.
/** The routed stages in the page's two groups (runtime stage-route.ts), by what each follows. */
export const STAGE_GROUPS = [
  { title: "settings.stagesWriting", stages: WRITING_STAGES },
  { title: "settings.stagesBackground", stages: BACKGROUND_STAGES },
] as const satisfies readonly { title: Key; stages: readonly RouteStage[] }[]
export const STAGE_KEYS = {
  narrate: "settings.stageNarrate",
  polish: "settings.stagePolish",
  author: "settings.stageAuthor",
  lookup: "settings.stageLookup",
  record: "settings.stageRecord",
  direct: "settings.stageDirect",
} as const satisfies Record<RouteStage, Key>
export const isHatStage = (s: RouteStage): s is HatStage => (HAT_STAGES as readonly string[]).includes(s)
/** A following template menu's value for "no template" (`null` in the row); `""` is "follow". */
export const HAT_NONE = "__none__"
/** A template menu's value: `""` (no template, or following another), `HAT_NONE` (none), or the id. */
export type HatMenuValue = HatId | "" | typeof HAT_NONE
export const hatOf = (v: HatMenuValue): HatId | undefined => (v === "" || v === HAT_NONE ? undefined : v)
/** One menu row (controls.tsx `Option`), and one a menu cannot offer, marked with why. */
export interface RouteOption<T extends string = string> {
  value: T
  label: string
  detail?: string // parts it from a row of the same label
  provider?: { id: string; name: string } // a model's: the menu's rail, and a word the palette finds it by
  glyph?: string
  wrap?: boolean
}
export interface StaleOption<T extends string = string> extends RouteOption<T> {
  reason: "removed" | "disabled"
}
/** Every model of every enabled provider, as menu rows keyed by `pairKey` and named by `identify().displayName`. */
export const modelOptions = (providers: readonly Provider[], names: Names = {}): RouteOption[] => {
  const models = providers
    .filter((p) => p.enabled)
    .flatMap((provider) => provider.models.map(({ id }) => ({ provider, id })))
  return modelRows(models, (m) => pairKey({ provider: m.provider.id, model: m.id }), names)
}
/** The template menu's rows; a wrapping template's row carries the wrap mark (controls.tsx `WrapMark`). */
export const hatOptions = (hats: readonly Hat[]): RouteOption<HatId>[] =>
  hats.map((h) => ({ value: h.id, label: h.name, ...(hatWraps(h) && { wrap: true }) }))
/** A pair the menus cannot offer (its provider off, or it or its model gone) still shows what the row holds, marked;
 *  the next turn on it fails naming the provider, so the trigger must not look unset. */
export const staleModelOption = (ps: readonly Provider[], pair: Pair | undefined, names: Names = {}) => {
  const s = stalePair(ps, pair)
  return s && { value: pairKey(pair!), label: identify(names, s.model).displayName, reason: s.reason, glyph: s.model }
}
/** A template id no template holds any more, shown as its id. */
export const staleHatOption = (hats: readonly Hat[], id: HatId | null | undefined): StaleOption<HatId> | undefined =>
  id && !hats.some((h) => h.id === id) ? { value: id, label: id, reason: "removed" } : undefined

/** A pair as the model menu names it (its row, or its stale marker's words); undefined when unset. What a "follow
 *  main" row says it follows (the play sheet, play-sheet.tsx). */
export const pairLabel = (ps: readonly Provider[], pair: Pair | undefined, names: Names = {}): string | undefined =>
  pair &&
  (modelOptions(ps, names).find((o) => o.value === pairKey(pair))?.label ?? staleModelOption(ps, pair, names)?.label)
/** A template as the template menu names it (its id once it is gone); undefined for none. */
export const hatLabel = (hats: readonly Hat[], id: string | null | undefined): string | undefined =>
  id ? (hats.find((h) => h.id === id)?.name ?? id) : undefined

/** A following template menu's value for what the row holds. */
export const hatValue = (held: HatId | null | undefined): HatMenuValue => (held === null ? HAT_NONE : (held ?? ""))
export const stageHatValue = (route: Routing, stage: HatStage): HatMenuValue => hatValue(route.stageHats?.[stage])

/** The main model. */
export const withDefaultPair =
  (pair: Pair) =>
  (r: Routing): Routing => ({ ...r, default: pair })
/** The secondary model, or (undefined) back to following the main one. */
export const withSecondaryPair =
  (pair: Pair | undefined) =>
  (r: Routing): Routing => {
    const { secondary: _, ...rest } = r
    return pair ? { ...rest, secondary: pair } : rest
  }
/** The secondary template from its menu value: `""` follows the main one, `HAT_NONE` is none. */
export const withSecondaryHat =
  (value: HatMenuValue) =>
  (r: Routing): Routing => {
    const { secondaryHat: _, ...rest } = r
    return value === "" ? rest : { ...rest, secondaryHat: hatOf(value) ?? null }
  }
/** A stage's own model, or (undefined) back to following its group's. */
export const withStagePair =
  (stage: RouteStage, pair: Pair | undefined) =>
  (r: Routing): Routing => {
    const { [stage]: _, ...rest } = r.stages ?? {}
    return { ...r, stages: pair ? { ...rest, [stage]: pair } : rest }
  }
/** The main template, or (undefined) none. */
export const withMainHat =
  (id: HatId | undefined) =>
  (r: Routing): Routing => {
    const { hat: _, ...rest } = r
    return id ? { ...rest, hat: id } : rest
  }
/** The recent transcript's ceiling a routing row holds (runtime budget.ts `WindowSetting`; none: the app's default), and
 *  the edit setting it for every story: the one the row holds leaves it as it is (wire.ts `putRouting` sends nothing). */
export const recentCeiling = (budget?: WindowSetting) => (budget ? budget.ceiling : APP_DEFAULT_RECENT_TOKENS)
export const withBudget =
  (ceiling: number | null) =>
  (r: Routing): Routing =>
    recentCeiling(r.budget) === ceiling ? r : { ...r, budget: { ceiling } }
/** A stage's template from its menu value (`stageHatValue`): `""` follows its group's, `HAT_NONE` is none; an empty
 *  `stageHats` is left out. */
export const withStageHat =
  (stage: HatStage, value: HatMenuValue) =>
  ({ stageHats, ...base }: Routing): Routing => {
    const { [stage]: _, ...rest } = stageHats ?? {}
    const next = value === "" ? rest : { ...rest, [stage]: value === HAT_NONE ? null : value }
    return Object.keys(next).length ? { ...base, stageHats: next } : base
  }
/** By stage on (an empty `stages`) or off (`stages` and `stageHats` both dropped). */
export const flipByStage = (r: Routing): Routing => {
  const { stages, stageHats: _, ...rest } = r
  return stages ? rest : { ...rest, stages: {} }
}

/** Whether the secondary card sets nothing of its own, so the main one speaks for both. */
const secondaryFollows = (route: Routing) => !route.secondary && route.secondaryHat === undefined
/** Under the main card while by stage is off: the main template against the stages that follow it. */
export const mainConflicts = (providers: readonly Provider[], hats: readonly Hat[], route: Routing): HatConflict[] => {
  const h = hats.find((item) => item.id === route.hat)
  if (route.stages || !h) return []
  return hatTemplateConflicts(
    providers,
    route,
    h,
    secondaryFollows(route) ? HAT_STAGES : HAT_STAGES.filter((s) => !inBackground(s)),
  )
}
/** Under the secondary card while by stage is off: its template against its model, as record runs on them. */
export const secondaryConflicts = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  route: Routing,
): HatConflict[] => (route.stages || secondaryFollows(route) ? [] : stageConflicts(providers, hats, route, "record"))
/** Under one stage's card: its template against its model. */
export const stageConflicts = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  route: Routing,
  stage: RouteStage,
): HatConflict[] =>
  isHatStage(stage) ? hatConflicts(providers, hats, stagePair(route, stage), stageHat(route, stage), stage) : []
/** Under the main card while by stage is off: the main template's notes on narrate's connection (the main model). */
export const mainNotes = (providers: readonly Provider[], hats: readonly Hat[], route: Routing): HatNote[] =>
  route.stages ? [] : hatNotes(providers, hats, route.default, route.hat)
/** Under one stage's card: its template's notes on its model (narrate alone has any). */
export const stageNotes = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  route: Routing,
  stage: RouteStage,
): HatNote[] =>
  isHatStage(stage) ? hatNotes(providers, hats, stagePair(route, stage), stageHat(route, stage), stage) : []
/** A note in words, read where it is drawn. */
export const noteText = (n: HatNote): string => {
  switch (n) {
    case "wrap":
      return t("settings.hatWrapNote")
    case "gemini_unstreamed":
      return t("settings.hatGeminiUnstreamed")
  }
}
/** A conflict in words, read where it is drawn (a function, so it follows the locale). */
export const conflictText = (c: HatConflict): string => {
  switch (c) {
    case "prefill":
      return t("settings.hatNeedsPrefill")
    case "deliver_prefill":
      return t("settings.hatDeliverNoPrefill")
    case "deliver_tools":
      return t("settings.hatDeliverNeedsTools")
    case "handshake_tools":
      return t("settings.hatHandshakeNeedsTools")
    case "reasoning_unsigned":
      return t("settings.hatReasoningUnsigned")
  }
}
