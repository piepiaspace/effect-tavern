import { AgentDefinition } from "./agents/definition.ts"
import { BUILTIN_AGENTS } from "./agents/builtin.ts"
import { cardAgents, resolveAgents } from "./agents/resolve.ts"
import { Schema } from "effect"
import { Cond, isNever } from "./cond.ts"
import { conditionNotes, Fragment } from "./fragment.ts"
import { CardId } from "./ids.ts"
import { checkAssetIds, checkContextPolicies, entryFields, fixedPosition, judgeMisplaced } from "./lore.ts"
import { Media } from "./media.ts"
import { expand, Name, nameOk, Names } from "./names.ts"
import { unlocks } from "./paths.ts"
import { PipelinePolicy } from "./plan.ts"
import { Entry } from "./polish.ts"
import { CardLogic, JsonPatchSchema, normalizePointer, parseScopePath, StateSpec, type ResolvedNode } from "./state.ts"
import { StorybookSpec } from "./storybook.ts"
import { Catalog, Theater } from "./theater.ts"
import { ViewSpec } from "./frontend/schema.ts"

// ───────── Display & Meter Helpers (over CompiledState ResolvedNode) ─────────

const statePointer = (path: string): string | undefined => {
  const parsed = parseScopePath(path)
  return parsed.namespace === "state" ? parsed.pointer : undefined
}

const cutsOf = (c: Cond | undefined, pointer: string): number[] =>
  !c
    ? []
    : "all" in c
      ? c.all.flatMap((x) => cutsOf(x, pointer))
      : "any" in c
        ? c.any.flatMap((x) => cutsOf(x, pointer))
        : "not" in c
          ? cutsOf(c.not, pointer)
          : "op" in c && statePointer(c.path) === pointer
            ? [c.op === "gt" || c.op === "lte" ? c.value + 1 : c.value]
            : []

export const cuts = (path: string, min: number, max: number, whens: readonly (Cond | undefined)[] = []): number[] => {
  const ptr = normalizePointer(path)
  return [...new Set([0, ...whens.flatMap((w) => cutsOf(w, ptr))].filter((x) => x > min && x < max))].sort(
    (a, b) => a - b,
  )
}

export type Drawn = { as: "steps" } | { as: "gauge" | "scale"; cuts: number[] } | { as: "value" }

export const drawn = (node: ResolvedNode, whens: readonly (Cond | undefined)[] = []): Drawn => {
  if (node.kind === "enum" && node.enumValues?.length) return { as: "steps" }
  if (node.kind !== "integer" || node.min === undefined || node.max === undefined) return { as: "value" }
  const bands = node.annotations.bands ?? []
  const c = [...new Set([...cuts(node.pointer, node.min, node.max, whens), ...bands.slice(1).map((b) => b.min)])].sort(
    (a, b) => a - b,
  )
  return { as: node.annotations.view ?? (node.min < 0 || c.length >= 2 ? "scale" : "gauge"), cuts: c }
}

// ───────── Lore & Persona ─────────

export const LoreEntry = Schema.Struct({
  ...entryFields,
  ...conditionNotes,
  text: Schema.optionalKey(Schema.String),
  layers: Schema.optionalKey(Schema.Array(Schema.String)),
  unlock: Schema.optionalKey(Schema.Union([Cond, Schema.Array(Cond)])),
  offer: Schema.optionalKey(Cond),
}).check(
  Schema.makeFilter(
    (e) =>
      ((e.text !== undefined) !== (e.layers !== undefined) && e.layers?.length !== 0) ||
      "provide text or one or more layers, exclusively",
  ),
  Schema.makeFilter((e) => !judgeMisplaced(e) || "judge needs a model-readable on_demand entry"),
)
export type LoreEntry = typeof LoreEntry.Type

export const loreLayers = (e: LoreEntry): readonly string[] => e.layers ?? [e.text!]
export const unlocked: Cond = { all: [] }
export const closed: Cond = { any: [] }

export const staticLore = (e: LoreEntry): boolean => {
  const unlock = e.unlock ?? unlocked
  const offer = e.offer ?? closed
  const gates = Array.isArray(unlock) ? unlock : [unlock]
  return (
    loreLayers(e).length === 1 &&
    gates.length === 1 &&
    "all" in gates[0] &&
    !gates[0].all.length &&
    (("any" in offer && !offer.any.length) || ("all" in offer && !offer.all.length))
  )
}

/** How an entry's own gate stands: `none` of its own, `never` (held out of play until one is written), or `wired`. */
export type Gate = "none" | "never" | "wired"
export const fictionGate = (f: Fragment): Gate => (!f.when ? "none" : isNever(f.when) ? "never" : "wired")
export const loreGate = (e: LoreEntry): Gate => {
  const first = unlocks(e)[0]
  return first && isNever(first) ? "never" : staticLore(e) ? "none" : "wired"
}

export const normalizeLore = (e: LoreEntry) => ({
  ...e,
  layers: loreLayers(e),
  unlock: e.unlock ?? unlocked,
  offer: e.offer ?? closed,
  position: staticLore(e) ? fixedPosition(e) : undefined,
})
export const activeLore = (card: Card) => card.lore.filter((e) => e.enabled !== false).map(normalizeLore)

export const CardPersona = Schema.Struct({ name: Schema.optionalKey(Name), text: Schema.optionalKey(Schema.String) })
export type CardPersona = typeof CardPersona.Type
export const hasCardPersona = (card: { persona?: CardPersona }) =>
  Boolean(card.persona?.name?.trim() || card.persona?.text?.trim())
export const personaName = (p?: CardPersona): string | undefined =>
  p?.name && nameOk(p.name) ? p.name.trim() || undefined : undefined
export const personaLabel = (p?: CardPersona): string =>
  personaName(p) ?? (p?.text?.trim() ?? "").split(/(?<=[。！？!?])\s*|(?<=\.)(?:\s+|$)/)[0]
/** The persona a card is drawn under (layer.ts): none when the player set none (`worn` null), the card's own when the
 *  player's yields to it or there is none, else the player's. */
export const wornPersona = <W extends { readonly yields?: boolean | undefined }>(
  card: { persona?: CardPersona } | undefined,
  worn: W | null | undefined,
) => {
  const useCard = !!card && (!worn || !!worn.yields) && hasCardPersona(card)
  return {
    persona: worn === null ? undefined : useCard ? card.persona : worn,
    useCard,
  }
}

// ───────── Greetings, Passages, Card ─────────

const nodeFields = {
  text: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  patches: Schema.optionalKey(JsonPatchSchema),
  events: Schema.optionalKey(Schema.Array(Schema.String)),
}
export const Greeting = Schema.Struct({
  title: Schema.optionalKey(Schema.String), // the opening's name where a player picks one; never sent
  ...nodeFields,
})
export type Greeting = typeof Greeting.Type

export const Passage = Schema.Struct({
  ...nodeFields,
  when: Cond,
  boundary: Schema.optionalKey(Schema.Boolean), // opens a new transcript window (a chapter break); state folds on
  end: Schema.optionalKey(Schema.Boolean),
})
export type Passage = typeof Passage.Type

/** An opening as a player picks it. One with a note is `narrated`: the model writes its prose from the note when the
 *  story begins, so its text is only a caption, the note's first line when the author wrote none. */
export const shownGreeting = ({ title, text, note }: Greeting) => {
  const narrated = !!note?.trim()
  return {
    ...(title?.trim() && { title: title.trim() }),
    text: text?.trim() || !narrated ? (text ?? "") : note!.trim().split("\n")[0],
    ...(narrated && { narrated }),
  }
}
export type ShownGreeting = ReturnType<typeof shownGreeting>

export const expandGreeting = (g: ShownGreeting, names: Names): ShownGreeting => ({
  ...g,
  ...(g.title && { title: expand(g.title, names) }),
  text: expand(g.text.trim(), names),
})

export const Card = Schema.Struct({
  id: CardId,
  title: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  heading: Schema.optionalKey(Schema.String), // JSON Pointer or dot-path into card.state (e.g. "/day" or "/boat/moor")
  creator: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  persona: Schema.optionalKey(CardPersona),
  fiction: Schema.Array(Fragment),
  greetings: Schema.Array(Greeting),
  passages: Schema.optionalKey(Schema.Array(Passage)),
  state: Schema.optionalKey(StateSpec),
  logic: Schema.optionalKey(CardLogic),
  over: Schema.optionalKey(Cond),
  lore: Schema.Array(LoreEntry),
  guard: Schema.Array(Schema.String),
  /** Stage switches over the default RP turn; active storybook knots and the command stand over them, and the story's
   *  policy clamps the result (plan.ts). */
  pipeline: Schema.optionalKey(PipelinePolicy),
  agents: Schema.optionalKey(Schema.Array(AgentDefinition)),
  storybook: Schema.optionalKey(StorybookSpec),
  views: Schema.optionalKey(Schema.Array(ViewSpec)),
  catalogs: Schema.optionalKey(Schema.Array(Catalog)),
  theaters: Schema.optionalKey(Schema.Array(Theater)),
  media: Schema.optionalKey(Media),
  lexicon: Schema.optionalKey(Schema.Array(Entry)),
  names: Schema.optionalKey(Names),
})
export type Card = typeof Card.Type

/** Strict: a key the card schema does not name is an error, never silently dropped (a view's top-level `height`, a
 *  misspelt `frame` key, the removed top-level `weight`). Every issue at once: a card missing four keys hears of four. */
const decodeCardSchema = Schema.decodeUnknownSync(Card, { onExcessProperty: "error", errors: "all" })
export const decodeCard = (value: unknown): Card => {
  if (value && typeof value === "object" && "lore" in value) checkContextPolicies(value.lore)
  const card = decodeCardSchema(value)
  for (const field of ["fiction", "lore", "lexicon", "theaters"] as const) checkAssetIds(field, card[field])
  if (card.agents?.length || card.theaters?.some((t) => t.agentRef !== undefined)) {
    const roles = resolveAgents({}, [...BUILTIN_AGENTS, ...cardAgents(card.id, card.agents ?? [])])
    // what a media work makes comes from the player's outside tools alone: one that asks for none could make nothing
    for (const { id, works, capabilities } of card.agents ?? [])
      if (
        works.media &&
        !capabilities.some((p) => works.media.packs.includes(p.id) && p.capabilities.some((c) => c.kind === "external"))
      )
        throw new Error(`Agent ${id}: its media work needs a pack with "external"`)
    for (const t of card.theaters ?? []) {
      if (!t.agentRef) continue
      const id = t.agentRef.includes(":") ? t.agentRef : `card:${card.id}:${t.agentRef}`
      if (roles[id]?.definition.works.product?.completion.kind !== "json")
        throw new Error(`Theater ${t.id}: no product work on agent ${t.agentRef}`)
    }
  }
  return card
}
