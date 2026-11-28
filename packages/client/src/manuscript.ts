// The workshop's reading of a card, and its way back (docs/unified-entry-brief.md §4.2):
// Tab 1 (卡面与开场): title, summary, default POV (`card.pov`), default player persona (`card.persona`), and
// openings (`card.greetings`).
// Tab 2 (提示词): `card.fiction` and `card.lore` projected as `PromptItem[]` for the shared `PromptsTab`.
//
// Untouched blocks carry their original `from` object back verbatim so `same(cardOf(card, manuscriptOf(card)), card)`
// is strictly true for every card on the shelf. Pure data, no Solid, no DOM: test/manuscript.ts.
import {
  loreLayers,
  staticLore,
  type Card,
  type CardPov,
  type Greeting,
  type LoreEntry,
} from "@effect-tavern/runtime/src/card.ts"
import { policy } from "@effect-tavern/runtime/src/context.ts"
import type { Fragment } from "@effect-tavern/runtime/src/fragment.ts"
import { holes } from "@effect-tavern/runtime/src/names.ts"
import {
  cleanEntrySlug,
  cleanReferenceEntry,
  entryModeOf,
  isGeneratedSlug,
  MAX_ENTRY_SECTIONS,
  promptBaseline,
  stripUiPrefix,
  uniqueUiId,
  type PackSection,
  type PromptItem,
  type PromptMode,
} from "./pack.ts"

export interface Opening {
  key: number
  text: string
  from?: Greeting
}

export interface Manuscript {
  title: string
  summary: string
  pov: CardPov | undefined
  povText: string
  persona: string
  names: Readonly<Record<string, string>>
  openings: readonly Opening[]
  prompts: readonly PromptItem[]
}

let keys = 0
const key = () => ++keys
const said = (s: string) => s.trim() !== ""

/** Whether a fiction fragment carries structural rules (`when` or non-system dialogue `role`) that lock its mode. */
export const isConstrainedFiction = (f: Fragment): boolean =>
  f.when !== undefined || (f.role !== undefined && f.role !== "system")

const claimId = (base: string, used: Set<string>): string => {
  let id = base
  let n = 2
  while (used.has(id)) id = `${base}-${n++}`
  used.add(id)
  return id
}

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
    const base = cleanEntrySlug(s.id) || cleanEntrySlug(s.title) || `sec-${out.length + 1}`
    const id = claimId(base, seen)
    const title = s.title.trim()
    out.push({ id, ...(title && { title }), text: s.body })
  }
  return out
}

/** Project `card.fiction` and `card.lore` into one `PromptItem[]` list for `PromptsTab(source="card")`. */
export const cardPromptsOf = (card: Card): PromptItem[] => {
  const out: PromptItem[] = []
  const usedIds = new Set<string>()

  for (const f of card.fiction) {
    const fields: Omit<PromptItem, "id" | "from"> = {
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
      position: e.at === "tail" ? "tail" : "head",
      residency: p.residency,
      playerAccess: p.access.player,
      sections: (e.sections ?? []).map((s, si) => ({
        id: s.id || `sec-${si + 1}`,
        title: s.title ?? (!isGeneratedSlug(s.id) ? s.id : ""),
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
  pov: card.pov,
  povText: card.povText ?? "",
  persona: card.persona ?? "",
  names: card.names ? { ...card.names } : {},
  openings: card.greetings.map((g) => ({ key: key(), text: g.text ?? "", from: g })),
  prompts: cardPromptsOf(card),
})

/** Every `{{key}}` placeholder referenced across the manuscript's texts (and any read-only card texts), plus any keys already in `m.names`. */
export const cardHoles = (m: Manuscript, card?: Card): string[] => {
  const text = [
    m.povText,
    m.persona,
    ...m.openings.flatMap((o) => [o.text, o.from?.note ?? ""]),
    ...m.prompts.flatMap((p) => [
      p.title,
      p.hint,
      ...(p.layers ?? [p.body]),
      ...p.sections.flatMap((s) => [s.title, s.body]),
    ]),
    ...(card?.passages ?? []).flatMap((g) => [g.text ?? "", g.note ?? ""]),
    ...(card?.guard ?? []),
    ...(card?.rules.actions ?? []).flatMap((a) => [
      a.text,
      a.roll && typeof a.roll === "object" && "judge" in a.roll ? a.roll.judge : "",
    ]),
    ...(card?.rules.readouts ?? []).flatMap((q) => [q.text, ...q.options.map((o) => o.text)]),
    ...(card?.products ?? []).map((p) => p.text ?? ""),
  ].join("\n")
  const found = holes(text)
  for (const k of Object.keys(m.names)) if (!found.includes(k)) found.push(k)
  return found
}

export const withCardName = (m: Manuscript, nameKey: string, value: string): Manuscript => {
  if (value === "") {
    const { [nameKey]: _, ...rest } = m.names
    return { ...m, names: rest }
  }
  return { ...m, names: { ...m.names, [nameKey]: value } }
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
    if (o.from && o.text === (o.from.text ?? "")) return [o.from]
    if (said(o.text)) return [{ ...o.from, text: o.text }]
    return o.from?.note === undefined ? [] : [put(o.from, "text", undefined)]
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
    // 1. Existing fiction items: untouched stays verbatim; edited plain fiction stays in fiction while always + unsectioned,
    //    and migrates to card.lore once switched to auto/manual or given sections.
    if (item.from?.kind === "fiction") {
      const raw = item.from.raw
      if (promptBaseline(item) === item.from.baseline) {
        nextFiction.push(raw)
        continue
      }
      const staysFiction = isConstrainedFiction(raw) || (item.mode === "always" && item.sections.length === 0)
      if (staysFiction) {
        if (!said(item.body)) continue
        let frag = put({ ...raw, text: item.body }, "label", word(item.title, raw.label))
        frag = put(frag, "enabled", item.enabled === false ? false : undefined)
        if (!isConstrainedFiction(raw)) {
          frag = put(frag, "at", item.position === "tail" ? "tail" : undefined)
        }
        nextFiction.push(frag)
        continue
      }
      // Plain fiction promoted to auto/manual or given sections -> write into card.lore below.
    }

    // 2. Newly created always + unsectioned prompts land in card.fiction so standing persona/style prose
    //    does not pollute the independent Decision checker `<world>`.
    if (item.from === undefined && item.mode === "always" && item.sections.length === 0) {
      if (!said(item.body)) continue
      const baseId =
        cleanEntrySlug(item.title) || cleanEntrySlug(stripUiPrefix(item.id)) || `fiction-${nextFiction.length + 1}`
      const fid = claimId(baseId, usedFictionIds)
      const label = item.title.trim()
      const frag: Fragment = {
        id: fid,
        ...(label && { label }),
        text: item.body,
        ...(item.position === "tail" && { at: "tail" }),
        ...(item.enabled === false && { enabled: false }),
      }
      nextFiction.push(frag)
      continue
    }

    // 3. Existing untouched lore stays verbatim.
    if (item.from?.kind === "lore" && promptBaseline(item) === item.from.baseline) {
      nextLore.push(item.from.raw)
      continue
    }

    // 4. Edited/multi-layer lore, promoted fiction, or new on_demand/manual/sectioned prompts -> card.lore.
    const rawFrom = item.from?.kind === "lore" ? item.from.raw : undefined
    const isMulti = (item.layers?.length ?? 0) > 1
    if (isMulti && rawFrom) {
      const layers = item.layers!
      if (!layers.some((l) => l.trim())) continue
      const title = item.title.trim()
      const summary = item.hint.trim()
      const sections = cleanSections(item.sections)
      const entry: LoreEntry = {
        id: rawFrom.id,
        ...(title && { title }),
        ...(summary && { summary }),
        layers: [...layers],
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
      id:
        rawFrom?.id ??
        (item.from?.kind === "fiction"
          ? cleanEntrySlug(item.from.raw.id) || cleanEntrySlug(item.title) || `entry-${nextLore.length + 1}`
          : cleanEntrySlug(item.title) || cleanEntrySlug(stripUiPrefix(item.id)) || `entry-${nextLore.length + 1}`),
      ...(item.title.trim() && { title: item.title.trim() }),
      ...(item.hint.trim() && { summary: item.hint.trim() }),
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

    const uid = rawFrom ? rawFrom.id : claimId(cleaned.id, usedLoreIds)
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
  next = put(next, "pov", m.pov)
  next = put(next, "povText", m.pov === undefined ? undefined : word(m.povText, card.povText))
  next = put(next, "persona", word(m.persona, card.persona))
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
