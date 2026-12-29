// The pure half of the providers cluster: what the settings page
// computes over a Provider before a write, with no state and no wire. A provider's model list against the service's
// listing (the format rule: a listed model on another endpoint takes the listing's format unless the player set one),
// one entry's format and capabilities, the request drawer's draft and its way back, a template against the model it is
// worn on, and the models and templates as the menus offer them. models.tsx, providers.tsx, settings.tsx and the Agent
// page (agents.ts) draw and write; this file only answers.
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
import { t } from "./i18n.ts"
import type { HatId } from "@effect-tavern/runtime/src/ids.ts"
import { identify, type Names } from "@effect-tavern/provider/src/names.ts"
import { byName, modelRows, sortedModels } from "./model-name.ts"
import { pairedModel, stalePair } from "./pairs.ts"
import type { Pair } from "@effect-tavern/runtime/src/session.ts"
/** A hat's name no other hat holds (runtime fragment.ts, the library's `hats.put` holds writes to the same rule). */
export { uniqueAssetName } from "@effect-tavern/runtime/src/library.ts"
import type { Listed } from "./wire.ts"

export const FORMATS: Format[] = ["openai-compatible", "anthropic", "gemini"]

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
/** Whether a typed tool name can be sent: blank (a delivery tool's is then `narrative`, a handshake is left out) or one
 *  every vendor accepts. */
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
const takesTools = (providers: readonly Provider[], pair: Pair | undefined): boolean => {
  const on = pairedModel(providers, pair)
  return !on || capOf(on.p, on.m, "tools")
}
/** The part of a template a call sends: the narration's messages, or the one every other call reads. */
type HatSlot = "narrate" | "review"
/** Conflicts between the slots a call sends and the model it is worn on. */
export const hatConflicts = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  pair: Pair | undefined,
  hatId: string | undefined,
  slot: HatSlot = "narrate",
): HatConflict[] => {
  if (!hatId) return []
  const h = hats.find((x) => x.id === hatId)
  if (!h) return []
  const on = pairedModel(providers, pair)
  const noTools = !takesTools(providers, pair)
  const anthropic = on && formatOf(on.p, on.m) === "anthropic"
  const unsigned = anthropic && hatHasReasoning(h, slot)
  if (slot !== "narrate") {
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
/** A template's notes on the model it narrates on: the wrap's facts wherever it wraps and, under tool delivery, a
 *  gemini-format connection's unstreamed reply. Only the narration is delivered through the tool. */
export const hatNotes = (
  providers: readonly Provider[],
  hats: readonly Hat[],
  pair: Pair | undefined,
  hatId: string | undefined,
): HatNote[] => {
  const h = hatId ? hats.find((x) => x.id === hatId) : undefined
  if (!h || h.deliver !== "tool") return []
  const on = pairedModel(providers, pair)
  const gemini = on && formatOf(on.p, on.m) === "gemini"
  return [...(hatWraps(h) ? (["wrap"] as const) : []), ...(gemini ? (["gemini_unstreamed"] as const) : [])]
}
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

// ───────── Models and templates in the menus ─────────
/** Menu values round-trip opaque provider and model names, including control characters. */
export const pairKey = (p: Pair) => JSON.stringify({ provider: p.provider, model: p.model })
export const pairOf = (key: string): Pair => JSON.parse(key)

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
/** Every model of every enabled provider, as menu rows keyed by `pairKey` and named by `identify().displayName`:
 *  provider by provider, each one's models in order. */
export const modelOptions = (providers: readonly Provider[], names: Names = {}): RouteOption[] => {
  const models = providers
    .filter((p) => p.enabled)
    .sort(byName)
    .flatMap((provider) =>
      sortedModels(
        provider.models.map((m) => m.id),
        names,
      ).map((id) => ({ provider, id })),
    )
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

/** A pair as the model menu names it (its row, or its stale marker's words); undefined when unset. */
export const pairLabel = (ps: readonly Provider[], pair: Pair | undefined, names: Names = {}): string | undefined =>
  pair &&
  (modelOptions(ps, names).find((o) => o.value === pairKey(pair))?.label ?? staleModelOption(ps, pair, names)?.label)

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
