// The workshop's reading of a card, and its way back:
// Tab 1 (卡面与开场): title, summary, default player persona (`card.persona`), and
// openings (`card.greetings`).
// Tab 2 (提示词): `card.fiction` and `card.lore` projected as `PromptItem[]` for the shared `PromptsTab`.
// Tab 3 (状态与产物): `card.state` and `card.theaters` as they are, for `ProductsTab`; a field's words are read and
// written by state-fields.ts.
//
// Untouched blocks carry their original `from` object back verbatim so `same(cardOf(card, manuscriptOf(card)), card)`
// is strictly true for every card on the shelf. Pure data, no Solid, no DOM: test/manuscript.test.ts.
import {
  closed,
  fictionGate,
  loreGate,
  loreLayers,
  type Gate,
  type Card,
  type CardPersona,
  type Greeting,
  type LoreEntry,
} from "@effect-tavern/runtime/src/card.ts"
import { cardTextSlots } from "@effect-tavern/runtime/src/card-slots.ts"
import { policy } from "@effect-tavern/runtime/src/lore.ts"
import type { Cond } from "@effect-tavern/runtime/src/cond.ts"
import type { Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import { holes, isManagedName } from "@effect-tavern/runtime/src/names.ts"
import type { StateSpec } from "@effect-tavern/runtime/src/state.ts"
import type { StorybookSpec } from "@effect-tavern/runtime/src/storybook.ts"
import type { Theater } from "@effect-tavern/runtime/src/theater.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import {
  cleanReferenceEntry,
  entryModeOf,
  type PromptShelf,
  shelfOf,
  over,
  promptBaseline,
  put,
  uniqueUiId,
  type PromptItem,
  type PromptMode,
} from "./pack.ts"

/** The workshop tab an edit is read on: the prompts, or the state and the outputs, when those are all of the author's
 *  words it touches. */
export const manuscriptTab = (paths: readonly string[]): "card" | "prompts" | "products" => {
  const parts = new Set(paths.map((path) => path.split("/")[1]))
  if (CARD_TAB.some((part) => parts.has(part))) return "card"
  if (parts.has("fiction") || parts.has("lore")) return "prompts"
  return parts.has("theaters") || parts.has("state") ? "products" : "card"
}
const CARD_TAB: readonly (keyof Card)[] = ["title", "summary", "persona", "names", "greetings", "pipeline", "storybook"]

export interface Opening {
  key: number
  title: string
  text: string
  note?: string
  from?: Greeting
}

export interface Manuscript {
  title: string
  summary: string
  pipeline?: PipelinePolicy
  storybook?: StorybookSpec
  personaName: string
  personaText: string
  names: Readonly<Record<string, string>>
  openings: readonly Opening[]
  prompts: readonly PromptItem[]
  /** Absent on a card that has none, as the outputs are. */
  state?: StateSpec
  theaters?: readonly Theater[]
}

let keys = 0
const key = () => ++keys
const said = (s: string) => s.trim() !== ""

const policyFields = (mode: PromptMode, playerAccess: boolean) => ({
  access:
    mode === "manual"
      ? { model: false, player: true }
      : mode === "always"
        ? { model: true, player: false }
        : { model: true, player: playerAccess },
  activation: mode === "always" ? ("always" as const) : ("on_demand" as const),
})

const conditionOf = (
  e: Pick<Fragment, "condition" | "group">,
  gate: Gate,
): Pick<PromptItem, "condition" | "group" | "gate"> => ({
  ...(e.condition !== undefined && { condition: e.condition }),
  ...(e.group !== undefined && { group: e.group }),
  ...((gate !== "none" || said(e.condition ?? "")) && { gate }),
})

/** Where the workshop files a lore entry as the card holds it. */
export const loreShelf = (e: LoreEntry): PromptShelf =>
  shelfOf({ ...conditionOf(e, loreGate(e)), mode: entryModeOf(e, "card") })

/** Project `card.fiction` and `card.lore` into one `PromptItem[]` list for `PromptsTab(source="card")`. */
const cardPromptsOf = (card: Card): PromptItem[] => {
  const out: PromptItem[] = []
  const usedIds = new Set<string>()

  for (const f of card.fiction) {
    const fields: Omit<PromptItem, "id" | "from"> = {
      narrationOnly: true,
      title: f.label ?? "",
      body: f.text ?? "",
      enabled: f.enabled !== false,
      mode: "always",
      hint: "",
      position: f.at === "tail" ? "tail" : "head",
      residency: "window",
      playerAccess: false,
      sections: [],
      ...conditionOf(f, fictionGate(f)),
    }
    out.push({
      id: uniqueUiId(`fiction:${f.id}`, usedIds),
      ...fields,
      from: { kind: "fiction", raw: f, baseline: promptBaseline(fields) },
    })
  }

  for (const e of card.lore) {
    const p = policy("card", e)
    const rawLayers = loreLayers(e)
    const multi = rawLayers.length > 1
    const mode = entryModeOf(e, "card")
    const fields: Omit<PromptItem, "id" | "from"> = {
      // Keep unset explicit `title` empty so editing body/switch never solidifies an English `id` into `LoreEntry.title`.
      title: e.title ?? "",
      body: rawLayers[0] ?? "",
      ...(multi && { layers: [...rawLayers] }),
      enabled: e.enabled !== false,
      mode,
      hint: e.summary ?? "",
      ...(e.judge && { judge: e.judge }),
      position: e.at === "tail" ? "tail" : "head",
      residency: p.residency,
      playerAccess: p.access.player,
      sections: (e.sections ?? []).map((s, si) => ({
        id: s.id || `sec-${si + 1}`,
        title: s.title ?? "",
        body: s.text,
      })),
      ...conditionOf(e, loreGate(e)),
    }
    out.push({
      id: uniqueUiId(`lore:${e.id}`, usedIds),
      ...fields,
      from: { kind: "lore", raw: e, baseline: promptBaseline(fields) },
    })
  }

  return out
}

export const manuscriptOf = (card: Card): Manuscript => ({
  title: card.title ?? "",
  summary: card.summary ?? "",
  ...(card.pipeline && { pipeline: card.pipeline }),
  ...(card.storybook && { storybook: card.storybook }),
  personaName: card.persona?.name ?? "",
  personaText: card.persona?.text ?? "",
  names: card.names ? { ...card.names } : {},
  openings: card.greetings.map((g) => ({
    key: key(),
    title: g.title ?? "",
    text: g.text ?? "",
    note: g.note,
    from: g,
  })),
  prompts: cardPromptsOf(card),
  ...(card.state && { state: card.state }),
  ...(card.theaters && { theaters: card.theaters }),
})

const BLANK_CARD: Omit<Card, "id"> = { fiction: [], greetings: [], lore: [], guard: [] }

/** Every `{{key}}` placeholder referenced across the manuscript's texts (and any read-only card texts), plus any keys already in `m.names`. */
export const cardHoles = (m: Manuscript, card?: Card): string[] => {
  const text = cardTextSlots(cardOf(card ?? BLANK_CARD, m))
    .map(([, slot]) => slot)
    .join("\n")
  const found = holes(text)
  for (const k of Object.keys(m.names)) if (!found.includes(k)) found.push(k)
  return found.filter((k) => !isManagedName(k))
}

const NAME_KEY_RE = /^[A-Za-z_]\w*$/
export const validNameKey = (key: string): boolean => NAME_KEY_RE.test(key) && !isManagedName(key)

export const withCardName = (m: Manuscript, nameKey: string, value: string): Manuscript => {
  if (value === "") {
    const { [nameKey]: _, ...rest } = m.names
    return { ...m, names: rest }
  }
  return { ...m, names: { ...m.names, [nameKey]: value } }
}

export const renameCardName = (m: Manuscript, oldKey: string | null, newKey: string, value: string): Manuscript => {
  if (!oldKey || oldKey === newKey) return withCardName(m, newKey, value)
  const next: Record<string, string> = {}
  let placed = false
  for (const [k, v] of Object.entries(m.names)) {
    if (k === oldKey) {
      if (value !== "") next[newKey] = value
      placed = true
    } else if (k !== newKey) {
      next[k] = v
    }
  }
  if (!placed && value !== "") next[newKey] = value
  return { ...m, names: next }
}

export const added = {
  opening: (m: Manuscript): Manuscript => ({ ...m, openings: [...m.openings, { key: key(), title: "", text: "" }] }),
}

/** What the author left of an optional word: as it was read when they did not touch it (an empty or padded one
 *  included), else trimmed, and nothing when it is blank. */
export const word = (now: string, was: string | undefined): string | undefined =>
  now === (was ?? "") ? was : said(now) ? now.trim() : undefined

/** The gate as the card has it unless the author made the entry conditional here (held closed until an agent wires it)
 *  or took its condition off. */
const gateOf = <G>(item: PromptItem, was: Gate, gate: G | undefined): G | Cond | undefined =>
  (item.gate ?? "none") === was ? gate : item.gate ? closed : undefined

/** `card`, the card the manuscript was read from, with the manuscript written into it. One just read off a card writes
 *  that same card back, key for key. */
export const cardOf = <T extends Omit<Card, "id">>(card: T, m: Manuscript): T => {
  const greetings: Greeting[] = m.openings.flatMap((o): Greeting[] => {
    const title = word(o.title, o.from?.title)
    if (o.from && title === o.from.title && o.text === (o.from.text ?? "") && o.note === o.from.note) return [o.from]
    const text = said(o.text) ? o.text : undefined
    const note = o.note?.trim() ? o.note : undefined
    if (!text && !note) return []
    // a name just given leads the opening, where the source shows it above the prose
    const named: Greeting = o.from?.title === undefined && title !== undefined ? { title, ...o.from } : (o.from ?? {})
    return [put(put(put(named, "title", title), "text", text), "note", note)]
  })

  const nextFiction: Fragment[] = []
  const nextLore: LoreEntry[] = []
  const usedFictionIds = new Set<string>()
  const usedLoreIds = new Set<string>()

  // Reserve every existing fiction/lore ID upfront so new or promoted items never steal an existing entry's ID.
  for (const item of m.prompts) {
    if (item.from?.kind === "fiction") usedFictionIds.add(item.from.raw.id)
    else if (item.from?.kind === "lore") usedLoreIds.add(item.from.raw.id)
  }

  for (const item of m.prompts) {
    const from = item.from
    if (from && promptBaseline(item) === from.baseline) {
      if (from.kind === "fiction") nextFiction.push(from.raw)
      if (from.kind === "lore") nextLore.push(from.raw)
      continue
    }

    const rawFiction = from?.kind === "fiction" ? from.raw : undefined
    if (item.narrationOnly && item.mode === "always" && !item.sections.length) {
      if (!said(item.body)) continue
      const id = rawFiction?.id ?? uniqueUiId(from?.raw.id ?? item.id, usedFictionIds)
      nextFiction.push(
        over<Fragment>(rawFiction ?? { id }, {
          text: item.body,
          label: word(item.title, rawFiction?.label),
          enabled: item.enabled === false ? false : undefined,
          at:
            item.position === (rawFiction?.at ?? "head")
              ? rawFiction?.at
              : item.position === "tail"
                ? "tail"
                : undefined,
          when: gateOf(item, rawFiction ? fictionGate(rawFiction) : "none", rawFiction?.when),
          condition: word(item.condition ?? "", rawFiction?.condition),
          group: word(item.group ?? "", rawFiction?.group),
        }),
      )
      continue
    }

    const rawLore = from?.kind === "lore" ? from.raw : undefined
    const cleaned = cleanReferenceEntry(
      {
        id: from?.raw.id ?? item.id,
        title: item.title,
        summary: item.hint,
        judge: item.judge,
        text: item.body,
        at: item.gate ? undefined : item.position,
        sections: item.sections.map((s) => ({ id: s.id, title: s.title, text: s.body })),
        ...policyFields(item.mode, item.playerAccess),
        residency: item.residency,
      },
      `entry-${nextLore.length + 1}`,
      "card",
    )
    if (!cleaned) continue

    const id = rawLore?.id ?? uniqueUiId(cleaned.id, usedLoreIds)
    nextLore.push(
      over<LoreEntry>(rawLore ?? { id }, {
        title: undefined,
        summary: undefined,
        judge: undefined,
        at: undefined,
        sections: undefined,
        ...cleaned,
        id,
        ...(rawLore?.layers && {
          text: undefined,
          layers: item.layers?.map((text, i) => (said(text) ? text : rawLore.layers![i])) ?? [item.body],
        }),
        enabled: item.enabled === false ? false : undefined,
        unlock: gateOf(item, rawLore ? loreGate(rawLore) : "none", rawLore?.unlock),
        condition: word(item.condition ?? "", rawLore?.condition),
        group: word(item.group ?? "", rawLore?.group),
      }),
    )
  }

  let next = put(card, "title", word(m.title, card.title))
  next = put(next, "summary", word(m.summary, card.summary))
  if (m.pipeline !== card.pipeline) next = put(next, "pipeline", m.pipeline)
  if (m.storybook !== card.storybook) next = put(next, "storybook", m.storybook)
  if (m.state !== card.state) next = put(next, "state", m.state)
  if (m.theaters !== card.theaters) next = put(next, "theaters", m.theaters?.length ? m.theaters : undefined)
  const name = word(m.personaName, card.persona?.name)
  const text = word(m.personaText, card.persona?.text)
  if (name !== card.persona?.name || text !== card.persona?.text)
    next = put(
      next,
      "persona",
      name?.trim() || text?.trim()
        ? put(put<CardPersona, "name">(card.persona ?? {}, "name", name), "text", text)
        : undefined,
    )
  const sameNames = (() => {
    const ka = Object.keys(m.names)
    const kb = Object.keys(card.names ?? {})
    return (
      ka.length === kb.length && ka.every((k) => Object.hasOwn(card.names ?? {}, k) && m.names[k] === card.names![k])
    )
  })()
  if (!sameNames) {
    const cleanedNames: Record<string, string> = {}
    for (const [k, v] of Object.entries(m.names)) {
      const trimmed = v.trim()
      if (trimmed) cleanedNames[k] = trimmed
    }
    next = put(next, "names", Object.keys(cleanedNames).length ? cleanedNames : undefined)
  }
  return {
    ...next,
    fiction: nextFiction,
    greetings,
    lore: nextLore,
  }
}

/** Whether two cards are the same card, key for key: what decides that a save is due. */
export const same = (a: Card, b: Card): boolean => JSON.stringify(a) === JSON.stringify(b)
