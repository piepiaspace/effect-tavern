// The workshop's reading of a card, and its way back:
// Tab 1 (卡面与开场): title, summary, player character (`card.hasPlayerCharacter`), default player persona (`card.persona`), and
// openings (`card.greetings`).
// Tab 2 (提示词): `card.fiction` and `card.lore` projected as `PromptItem[]` for the shared `PromptsTab`.
//
// Untouched blocks carry their original `from` object back verbatim so `same(cardOf(card, manuscriptOf(card)), card)`
// is strictly true for every card on the shelf. Pure data, no Solid, no DOM: test/manuscript.test.ts.
import {
  loreLayers,
  staticLore,
  type Card,
  type CardPersona,
  type Greeting,
  type LoreEntry,
} from "@effect-tavern/runtime/src/card.ts"
import { policy } from "@effect-tavern/runtime/src/lore.ts"
import { isConstrainedFiction, type Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import { holes } from "@effect-tavern/runtime/src/names.ts"
import {
  cleanEntrySlug,
  cleanReferenceEntry,
  entryModeOf,
  MAX_ENTRY_SECTIONS,
  promptBaseline,
  uniqueUiId,
  type PackSection,
  type PromptItem,
  type PromptMode,
} from "./pack.ts"

export interface Opening {
  key: number
  text: string
  note?: string
  from?: Greeting
}

export interface Manuscript {
  title: string
  summary: string
  hasPlayerCharacter: boolean
  director: boolean
  playbook: string
  personaName: string
  personaText: string
  names: Readonly<Record<string, string>>
  openings: readonly Opening[]
  prompts: readonly PromptItem[]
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

const cleanSections = (raw: PromptItem["sections"]): PackSection[] => {
  const seen = new Set<string>()
  const out: PackSection[] = []
  for (const s of raw.slice(0, MAX_ENTRY_SECTIONS)) {
    if (!s.body.trim()) continue
    const base = cleanEntrySlug(s.id) || `sec-${out.length + 1}`
    const id = uniqueUiId(base, seen)
    const title = s.title.trim()
    out.push({ id, ...(title && { title }), text: s.body })
  }
  return out
}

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
  hasPlayerCharacter: card.hasPlayerCharacter !== false,
  director: !!card.director,
  playbook: typeof card.director === "object" ? (card.director.playbook ?? "") : "",
  personaName: card.persona?.name ?? "",
  personaText: card.persona?.text ?? "",
  names: card.names ? { ...card.names } : {},
  openings: card.greetings.map((g) => ({ key: key(), text: g.text ?? "", note: g.note, from: g })),
  prompts: cardPromptsOf(card),
})

/** Every `{{key}}` placeholder referenced across the manuscript's texts (and any read-only card texts), plus any keys already in `m.names`. */
export const cardHoles = (m: Manuscript, card?: Card): string[] => {
  const promptsIn = (value: unknown): string[] => {
    if (!value || typeof value !== "object") return []
    return Object.entries(value).flatMap(([key, child]) => [
      ...(key === "x-prompt" && typeof child === "string" ? [child] : []),
      ...promptsIn(child),
    ])
  }
  const stringsIn = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : value && typeof value === "object"
        ? Object.values(value).flatMap(stringsIn)
        : []
  const text = [
    m.personaText,
    m.playbook,
    ...m.openings.flatMap((o) => [o.text, o.note ?? ""]),
    ...m.prompts.flatMap((p) => [
      p.title,
      p.hint,
      p.judge ?? "",
      ...(p.layers ?? [p.body]),
      ...p.sections.flatMap((s) => [s.title, s.body]),
    ]),
    ...(card?.guard ?? []),
    ...(card?.passages ?? []).flatMap((g) => [g.text ?? "", g.note ?? ""]),
    ...(card?.theaters ?? []).flatMap((p) => [p.text, p.judge ?? ""]),
    ...promptsIn(card?.state),
    ...(card?.views ?? []).flatMap((view) => stringsIn(view.consts)),
  ].join("\n")
  const found = holes(text)
  for (const k of Object.keys(m.names)) if (!found.includes(k)) found.push(k)
  return found.filter((k) => k !== "user")
}

const NAME_KEY_RE = /^[A-Za-z_]\w*$/
export const validNameKey = (key: string): boolean => NAME_KEY_RE.test(key) && key !== "user"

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
  opening: (m: Manuscript): Manuscript => ({ ...m, openings: [...m.openings, { key: key(), text: "" }] }),
}

/** What the author left of an optional word: as it was read when they did not touch it (an empty or padded one
 *  included), else trimmed, and nothing when it is blank. */
const word = (now: string, was: string | undefined): string | undefined =>
  now === (was ?? "") ? was : said(now) ? now.trim() : undefined

/** `key` of `o` set to `v`, or gone when there is none: where it was among the keys, or at the end. */
const put = <T extends object, K extends keyof T>(o: T, key: K, v: T[K] | undefined): T => {
  const out = { ...o }
  if (v === undefined) delete out[key]
  else out[key] = v
  return out
}

/** `card`, the card the manuscript was read from, with the manuscript written into it. One just read off a card writes
 *  that same card back, key for key. */
export const cardOf = (card: Card, m: Manuscript): Card => {
  const greetings: Greeting[] = m.openings.flatMap((o): Greeting[] => {
    if (o.from && o.text === (o.from.text ?? "") && o.note === o.from.note) return [o.from]
    const greeting = put<Greeting, "text">(o.from ?? {}, "text", said(o.text) ? o.text : undefined)
    const note = o.note?.trim() ? o.note : undefined
    return greeting.text || note ? [put(greeting, "note", note)] : []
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
    const constrained = rawFiction && isConstrainedFiction(rawFiction)
    if (constrained || (item.narrationOnly && item.mode === "always" && !item.sections.length)) {
      if (!said(item.body)) continue
      const id = rawFiction?.id ?? uniqueUiId(from?.raw.id ?? item.id, usedFictionIds)
      let frag = put({ ...rawFiction, id, text: item.body }, "label", word(item.title, rawFiction?.label))
      frag = put(frag, "enabled", item.enabled === false ? false : undefined)
      if (!constrained) frag = put(frag, "at", item.position === "tail" ? "tail" : undefined)
      nextFiction.push(frag)
      continue
    }

    const rawFrom = item.from?.kind === "lore" ? item.from.raw : undefined
    const isMulti = (item.layers?.length ?? 0) > 1
    if (isMulti && rawFrom) {
      const original = loreLayers(rawFrom)
      const layers = item.layers!.map((text, i) => (said(text) ? text : original[i]))
      const title = item.title.trim()
      const summary = item.hint.trim()
      const judge = item.mode === "auto" && item.judge?.trim()
      const sections = cleanSections(item.sections)
      const entry: LoreEntry = {
        id: rawFrom.id,
        ...(title && { title }),
        ...(summary && { summary }),
        ...(judge && { judge }),
        layers,
        ...(rawFrom.unlock !== undefined && { unlock: rawFrom.unlock }),
        ...(rawFrom.offer !== undefined && { offer: rawFrom.offer }),
        ...(sections.length > 0 && { sections }),
        ...policyFields(item.mode, item.playerAccess),
        residency: item.residency,
        ...(item.enabled === false && { enabled: false }),
      }
      nextLore.push(entry)
      continue
    }

    const isStatic = !rawFrom || staticLore(rawFrom)
    const at =
      isStatic && item.mode === "always" && item.sections.length === 0 && item.position === "tail"
        ? ("tail" as const)
        : undefined
    const candidate = {
      id: from?.raw.id ?? item.id,
      ...(item.title.trim() && { title: item.title.trim() }),
      ...(item.hint.trim() && { summary: item.hint.trim() }),
      ...(item.judge && { judge: item.judge }),
      text: item.body,
      ...(at && { at }),
      ...(item.sections.length > 0 && {
        sections: item.sections.map((s) => ({
          id: s.id,
          ...(s.title.trim() && { title: s.title.trim() }),
          text: s.body,
        })),
      }),
      ...policyFields(item.mode, item.playerAccess),
      residency: item.residency,
    }
    const cleaned = cleanReferenceEntry(candidate, `entry-${nextLore.length + 1}`, "card")
    if (!cleaned) continue

    const uid = rawFrom ? rawFrom.id : uniqueUiId(cleaned.id, usedLoreIds)
    const entry: LoreEntry = {
      ...cleaned,
      id: uid,
      ...(rawFrom?.unlock !== undefined && { unlock: rawFrom.unlock }),
      ...(rawFrom?.offer !== undefined && { offer: rawFrom.offer }),
      ...(item.enabled === false && { enabled: false }),
    }
    nextLore.push(entry)
  }

  let next = put(card, "title", word(m.title, card.title))
  next = put(next, "summary", word(m.summary, card.summary))
  if (m.hasPlayerCharacter !== (card.hasPlayerCharacter !== false))
    next = put(next, "hasPlayerCharacter", m.hasPlayerCharacter ? undefined : false)
  const director = card.director
  const priorBook = typeof director === "object" ? (director.playbook ?? "") : ""
  if (m.director !== !!director || m.playbook !== priorBook) {
    const codeMode = typeof director === "object" ? director.codeMode : undefined
    const spec =
      m.playbook.trim() || codeMode !== undefined
        ? { ...(m.playbook.trim() && { playbook: m.playbook }), ...(codeMode !== undefined && { codeMode }) }
        : true
    next = put(next, "director", m.director ? spec : undefined)
  }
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
