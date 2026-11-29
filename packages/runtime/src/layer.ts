// Resolve the authored rows in a single order: default pack, card, mounted packs, local.
import { entryFields, fixedPosition, checkContextPolicies } from "./lore.ts"
import { Schema } from "effect"
import { hasCardPersona, normalizeLore, type CardPersona, type Card } from "./card.ts"
import { Format, Fragment, Snippet, LocalSwitches, Writing, head, type Slotted } from "./fragment.ts"
import type { State } from "./cond.ts"
import { expand, nameOk, Names, unfilled } from "./names.ts"
import { Entry as LexiconEntry } from "./polish.ts"
import { ProductPatch, validate, type Catalog, type Product } from "./product.ts"
import { sourceKindFrom, type OmittedItem, type SourceRef } from "./trace.ts"

export const DEFAULT_SWITCH_SENTENCES = {
  "pov.first": "用第一人称「我」写玩家。",
  "pov.second": "用第二人称「你」写玩家。",
  "pov.third": "用玩家角色的名字、以第三人称写玩家。",
  "pov.none": "故事中没有固定的玩家角色，根据本轮输入自然推进叙事。",
  "echo.true": "开头可先用一句转述玩家本轮的言行，再写对方的反应。",
  "echo.false": "不要转述或扩写玩家本轮已输入的话，直接从对方或周遭的反应写起。",
  "agency.strict": "只承接玩家已给出的言行，不要替玩家扩写未说出口的话、未声明的动作或下一步决定。",
  "agency.free": "可以替玩家续写言行与决定，像合写一部小说那样推进。",
  "verbosity.concise": "每轮篇幅简短，一两段，点到即止。",
  "verbosity.medium": "每轮三四段，写到对方的反应落定为止。",
  "verbosity.detailed": "每轮篇幅从容，把动作、神态与周遭风物写足。",
}
export type SwitchSentenceKey = keyof typeof DEFAULT_SWITCH_SENTENCES
export const SWITCH_SENTENCE_KEYS = Object.keys(DEFAULT_SWITCH_SENTENCES) as SwitchSentenceKey[]
const field = Schema.optionalKey(Schema.String)
export const SwitchSentences = Schema.Struct(
  Object.fromEntries(SWITCH_SENTENCE_KEYS.map((k) => [k, field])) as Record<SwitchSentenceKey, typeof field>,
)
export type SwitchSentences = typeof SwitchSentences.Type
export type CompiledSwitchLine = {
  text: string
  rawText: string
  from: From
  path: "povText" | `switchSentences.${SwitchSentenceKey}` | `harness.${SwitchSentenceKey}`
}
type SwitchKey = keyof typeof LocalSwitches.Type

export const PackEntry = Schema.Struct({ ...entryFields, text: Schema.String })
export type PackEntry = typeof PackEntry.Type
export const Layer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  switchSentences: Schema.optionalKey(SwitchSentences),
  switches: Schema.optionalKey(Writing), // merged by key in rank order
  products: Schema.optionalKey(Schema.Array(ProductPatch)), // a new id whole (`locked`), an id below patched by label, text, on and trigger
  entries: Schema.optionalKey(Schema.Array(PackEntry)), // indexed as `<row>/<entry>`: one layer, no Cond
  lexicon: Schema.optionalKey(Schema.Array(LexiconEntry)),
  snippets: Schema.optionalKey(Schema.Array(Snippet)),
  format: Schema.optionalKey(Schema.Array(Format)),
  names: Schema.optionalKey(Names),
})
export type Layer = typeof Layer.Type
export const LocalProductRef = Schema.Struct({
  id: Schema.String,
  fromPack: Schema.optionalKey(Schema.String),
  on: Schema.Boolean,
})
export type LocalProductRef = typeof LocalProductRef.Type
export const LocalAssembly = Schema.Struct({
  mounts: Schema.optionalKey(Schema.Array(Schema.String)),
  names: Schema.optionalKey(Names),
  switches: Schema.optionalKey(LocalSwitches),
  products: Schema.optionalKey(Schema.Array(LocalProductRef)),
})
export type LocalAssembly = typeof LocalAssembly.Type
/** Per-card assembly and shelf metadata. A missing persona follows the default; null selects none. */
export const Local = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  card: Schema.String,
  ...LocalAssembly.fields,
  persona: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)), // the player's filing words (#133); the harness never reads, generates or translates them
})
export type Local = typeof Local.Type

/** A row as a player may store it: single-layer prompt entries; a product without Cond, recall or initial value,
 *  never world state (role theater or chronicle, shape text or list, fold latest or append). */
const decodeEntry = Schema.decodeUnknownSync(PackEntry)
const lockProduct = ({
  id,
  label,
  text,
  on,
  trigger,
  role,
  shape,
  fold,
  feed,
  surface,
}: ProductPatch): ProductPatch => ({
  id,
  ...(label !== undefined && { label }),
  ...(text !== undefined && { text }),
  ...(on !== undefined && { on }),
  ...(trigger !== undefined && { trigger }),
  ...((role === "theater" || role === "chronicle") && { role }),
  ...((shape?.kind === "text" || shape?.kind === "list") && {
    shape: { kind: shape.kind, ...(shape.max !== undefined && { max: shape.max }) },
  }),
  ...((fold === "latest" || fold === "append") && { fold }),
  ...(feed !== undefined && { feed }),
  ...(surface !== undefined && { surface }),
})
export const locked = ({ switches, switchSentences, ...row }: Layer): Layer => {
  const levels = Object.fromEntries(Object.entries(switches ?? {}).filter(([, value]) => value !== undefined))
  const sentences = Object.fromEntries(Object.entries(switchSentences ?? {}).filter(([, text]) => text.trim()))
  return {
    ...row,
    ...(Object.keys(levels).length > 0 && { switches: levels }),
    ...(Object.keys(sentences).length > 0 && { switchSentences: sentences }),
    ...(row.entries && { entries: row.entries.map((e) => decodeEntry(e)) }),
    ...(row.products && { products: row.products.map(lockProduct) }),
  }
}
const decodeRow = Schema.decodeUnknownSync(Layer)
const decodeLocalRow = Schema.decodeUnknownSync(Local)
/** The boundary's decoders: every stored row goes through the lock as it comes in. */
const checkEntries = (u: unknown) => {
  if (u && typeof u === "object" && "entries" in u) checkContextPolicies(u.entries)
}
export const decodeLayer = (u: unknown): Layer => {
  checkEntries(u)
  return locked(decodeRow(u))
}
export const decodeLocal = decodeLocalRow

/** A pickable pack declaration must be valid without a lower-ranked product. */
export function standaloneProducts(pack: Layer): Map<string, Product> {
  const products = new Map<string, Product>()
  for (const patch of pack.products ?? []) {
    if (!patch.text?.trim()) continue
    try {
      products.set(patch.id, validate({ role: "theater", shape: { kind: "text" }, ...lockProduct(patch) }))
    } catch {
      // A patch that needs another pack is only usable when that pack is mounted.
    }
  }
  return products
}

// ───────── resolve ─────────
export interface Rows {
  defaultPack?: Layer | undefined // the install's default pack: below the card (unless mounted here)
  packs?: readonly Layer[] | undefined // the library; `local.mounts` says which stand here, and in what order
  local?: Local | undefined
  // An inherited library persona yields as a whole to the card.
  persona?: { id?: string; name: string; text: string; yields?: boolean } | null | undefined
}
export type From = string // "card" | "local" | "harness" | a pack's id
export type Item<T> = T & { from: From; compiled?: true; persona?: CardPersona }
type ResolvedProduct = Item<Product> & {
  rawText?: string // original wording when name expansion changed the text
  inheritedFrom?: From | null // on a successful pick: source restored on removal, or null if the slot then disappears
}
export interface Resolved {
  standing: Slotted[] // fixed entry bodies shared by every stage
  frame: Item<Fragment>[] // effective persona and compiled writing switches
  tail: Item<Fragment>[]
  cardProducts: string[]
  products: ResolvedProduct[]
  entries: Item<PackEntry>[] // the lookup index's player-layer entries
  lexicon: Item<LexiconEntry>[] // keyed by pattern, the highest rank's copy standing (enabled: false switches off a lower rank's)
  snippets: Item<Snippet>[]
  format: Item<Format>[]
  names: Names
  holes: string[] // the holes nothing fills yet, in order of first appearance
  switches: {
    value: Writing
    sentences: Readonly<Record<SwitchSentenceKey, CompiledSwitchLine>>
    active: Partial<Record<SwitchKey, CompiledSwitchLine>>
    effectivePovLine?: string
  }
  // what the locks refused, nothing throws: a client words it by `kind` (one per lock), `why` is the CLI's and the tests'
  dropped: { from: From; kind: "name" | "product" | "entry"; id: string; why: string }[]
}

/** Independent checks see the same effective persona and card-owned standing text as the narrator. */
export const checkBackground = (layer: Resolved, state: State = {}): Slotted[] => [
  ...head(
    layer.frame.filter((f) => f.persona),
    { state },
  ),
  ...layer.standing.filter((m) => m.source?.kind === "card"),
]

export interface ResolvedTrace {
  resolved: Resolved
  omitted: OmittedItem[]
  sources: {
    frame: readonly SourceRef[]
    tail: readonly SourceRef[]
    entries: Readonly<Record<string, SourceRef>>
  }
}

function authorRows(card: Card, rows: Rows) {
  const local = rows.local
  const mounts = [...new Set(local?.mounts)]
  const def = rows.defaultPack
  // The player's rows in author order, each locked again: a row is only as good as what wrote it. A default pack the card
  // mounts stands at its mount rank alone.
  const base = def && !mounts.includes(def.id) ? { from: def.id, row: locked(def) } : undefined
  const mine = mounts.flatMap((id) => {
    const pack = rows.packs?.find((p) => p.id === id) ?? (def?.id === id ? def : undefined)
    return pack ? [{ from: pack.id, row: locked(pack) }] : []
  })
  const cardRow: Partial<Layer> = {
    ...(card.pov && { switches: { pov: card.pov } }),
    ...(card.pov && card.povText?.trim() && { switchSentences: { [`pov.${card.pov}`]: card.povText } }),
    ...(card.names && { names: card.names }),
    ...(card.lexicon && { lexicon: card.lexicon }),
  }
  const up: { from: From; row: Partial<Layer> }[] = [...(base ? [base] : []), { from: "card", row: cardRow }, ...mine]
  if (local)
    up.push({
      from: "local",
      row: { ...(local.switches && { switches: local.switches }), ...(local.names && { names: local.names }) },
    })
  return { base, mine, up }
}
function mergeSwitches(up: readonly { from: From; row: Partial<Layer> }[]) {
  return up.reduce<Writing>((value, { row }) => ({ ...value, ...row.switches }), {})
}
export function effectivePov(card: Card, rows: Rows) {
  return mergeSwitches(authorRows(card, rows).up).pov
}

/** Resolve authored declarations in rank order. Migration uses the same card locks to decide which legacy
 *  product edits can still apply as pack patches. */
export function authoredProducts(
  base: Layer | undefined,
  cardProducts: readonly ProductPatch[],
  mounts: readonly Layer[],
  refuse?: (from: From, id: string, why: string, label?: string) => void,
) {
  const stock = new Map<string, ResolvedProduct>()
  /** A player's product stands only valid: an invalid one is refused and what stood before stays. */
  const tryStock = (p: Partial<Product> & { id: string; from: From }, from: From) => {
    try {
      stock.set(p.id, validate(p) as Item<Product>)
    } catch (e) {
      refuse?.(from, p.id, e instanceof Error ? e.message : String(e), p.label)
    }
  }
  /** A toggle on an id nobody below declares says nothing about this card (a pack's `people` on a card without it). */
  const toggleOnly = (p: { id: string }) => Object.keys(p).every((k) => k === "id" || k === "on" || k === "trigger")
  // A successfully resolved card declaration locks the definition, including its trigger.
  // Pack patches retain the author of the question until they supply new wording.
  const cardIds = new Set<string>()
  const whole = (p: ProductPatch) => p.text !== undefined && p.shape !== undefined && p.role !== undefined
  const patched = (from: From, p: ProductPatch) => {
    const was = stock.get(p.id)
    if (was) {
      if (cardIds.has(p.id)) {
        if (p.on !== undefined) stock.set(p.id, { ...was, on: p.on })
        return
      }
      if (whole(p)) {
        tryStock({ ...p, from }, from)
        return
      }
      const { label, text, on, trigger } = p
      const patch = {
        ...(label !== undefined && { label }),
        ...(text !== undefined && { text }),
        ...(on !== undefined && { on }),
        ...(trigger !== undefined && { trigger }),
      }
      tryStock({ ...was, ...patch, from: text === undefined ? was.from : from }, from)
    } else if (toggleOnly(p)) return
    else if (p.text === undefined) refuse?.(from, p.id, "a new product needs text", p.label)
    else tryStock({ role: "theater", shape: { kind: "text" }, ...p, from }, from)
  }
  // the default pack's toggle on a card's own product: the card's `on`, when it writes one, goes over it
  const under = new Map<string, boolean>()
  for (const p of base?.products ?? [])
    if (toggleOnly(p) && p.on !== undefined && cardProducts.some((c) => c.id === p.id)) under.set(p.id, p.on)
    else patched(base!.id, p)
  for (const p of cardProducts) {
    const was = stock.get(p.id)
    const on = under.get(p.id)
    // the card's whole product stands on its own (its error fails the session at open); only a toggle-only defaultPack patch holds
    if (whole(p)) {
      cardIds.add(p.id)
      stock.set(p.id, validate({ ...(on !== undefined && { on }), ...p, from: "card" }))
    } else if (!was) {
      refuse?.("card", p.id, "no lower rank declares this product", p.label)
    } else
      try {
        stock.set(p.id, validate({ ...was, ...p, from: p.text === undefined ? was.from : "card" }))
        cardIds.add(p.id)
      } catch (e) {
        refuse?.("card", p.id, e instanceof Error ? e.message : String(e), p.label)
      }
  }
  for (const pack of mounts) for (const p of pack.products ?? []) patched(pack.id, p)
  return { stock, cardIds }
}

/** The one place a layer is merged, with full source & omission traces for Prompt Tree. */
export const resolveWithTrace = (
  card: Card,
  rows: Rows,
  meta: { cardId?: string; personaId?: string } = {},
): ResolvedTrace => {
  const dropped: Resolved["dropped"] = []
  const omitted: OmittedItem[] = []
  const { base, mine, up } = authorRows(card, rows)
  const packNames = new Map(
    [...(rows.packs ?? []), ...(rows.defaultPack ? [rows.defaultPack] : [])].map((p) => [p.id, p.name]),
  )
  const cardId = meta.cardId ?? card.id
  const personaId = rows.persona?.id ?? meta.personaId
  const sourceOf = (from: From, path?: string, extra: Partial<SourceRef> = {}): SourceRef => {
    const kind = sourceKindFrom(from, {
      persona: extra.personaId !== undefined || extra.personaName !== undefined,
    })
    return {
      kind,
      from,
      ...(path && { path }),
      ...(kind === "pack" && { packId: from, ...(packNames.get(from) && { packName: packNames.get(from) }) }),
      ...(kind === "card" && { cardId }),
      ...extra,
    }
  }
  const down = [...up].reverse() // the highest rank first: a menu, the polish hints

  const value = mergeSwitches(up)

  // ───────── names ─────────
  const worn = rows.persona
  const useCard = (!worn || worn.yields) && hasCardPersona(card)
  const persona = value.pov === "none" || worn === null ? undefined : useCard ? card.persona : worn
  const personaFrom = useCard ? "card" : "local"
  const pairs: [string, string][] = []
  const rejectName = (from: From, key: string, raw: string, why: string, path: string) => {
    dropped.push({ from, kind: "name", id: key, why })
    omitted.push({
      category: "name",
      id: key,
      reason: "invalid",
      detail: why,
      preview: raw,
      source: sourceOf(from, path, { label: key, rawText: raw }),
    })
  }
  for (const { from, row } of up) {
    for (const [key, raw] of Object.entries(row.names ?? {})) {
      if (key !== "user" && nameOk(raw)) pairs.push([key, raw])
      else
        rejectName(
          from,
          key,
          raw,
          key === "user" ? "user is supplied by persona.name" : "a name is one line with no {{",
          `names.${key}`,
        )
    }
  }
  const rawName = persona?.name
  if (rawName?.trim()) {
    if (nameOk(rawName)) pairs.push(["user", rawName.trim()])
    else rejectName(personaFrom, "user", rawName, "a name is one line with no {{", "persona.name")
  }
  const names: Names = Object.fromEntries(pairs)

  const zoneTracked: { item: Item<Fragment>; source: SourceRef }[] = []
  const sentences = {} as Record<SwitchSentenceKey, CompiledSwitchLine>
  for (const key of SWITCH_SENTENCE_KEYS) {
    const owner = down.find(({ row }) => row.switchSentences?.[key]?.trim())
    const from = owner?.from ?? "harness"
    const rawText = owner?.row.switchSentences?.[key] ?? DEFAULT_SWITCH_SENTENCES[key]
    const path: CompiledSwitchLine["path"] =
      from === "card" ? "povText" : from === "harness" ? `harness.${key}` : `switchSentences.${key}`
    sentences[key] = { from, rawText, path, text: expand(rawText, names) }
  }
  const active: Partial<Record<SwitchKey, CompiledSwitchLine>> = {}
  for (const id of ["pov", "echo", "agency", "verbosity"] as const) {
    const choice = value[id]
    if (choice === undefined || (value.pov === "none" && (id === "agency" || id === "echo"))) continue
    const line = sentences[`${id}.${choice}` as SwitchSentenceKey]
    active[id] = line
    zoneTracked.push({
      item: { id, text: line.rawText, from: line.from, compiled: true },
      source: sourceOf(line.from, line.path, { label: id, rawText: line.rawText }),
    })
  }
  const profile = persona?.text ?? ""
  if (names.user || profile.trim()) {
    zoneTracked.push({
      item: {
        id: "persona",
        label: "persona",
        from: personaFrom,
        persona: { ...(names.user && { name: rawName }), text: profile },
      },
      source: sourceOf(personaFrom, "persona.text", {
        rawText: profile,
        ...(useCard ? {} : { personaId, personaName: rawName }),
      }),
    })
  }
  const zone = zoneTracked.map((z) => z.item)
  const frameEntries = zoneTracked.map(({ item, source }) => {
    if (item.persona) {
      const text = expand(item.persona.text ?? "", names).trim()
      return { item: { ...item, persona: { ...item.persona, text } }, source }
    }
    return { item: { ...item, text: expand(item.text ?? "", names) }, source }
  })
  // ───────── products: a player row's whole or patched by rank, the card's over the default pack's ─────────
  const refuse = (from: From, id: string, why: string, label?: string) => {
    if (from !== "card") dropped.push({ from, kind: "product", id, why })
    omitted.push({
      category: "product",
      id,
      reason: "invalid",
      detail: why,
      source: sourceOf(from, `products.${id}`, { label: label ?? id }),
    })
  }
  const { stock, cardIds } = authoredProducts(
    base?.row,
    card.products ?? [],
    mine.map(({ row }) => row),
    refuse,
  )
  const picks = new Map<string, Map<string, Product>>()
  for (const ref of new Map(rows.local?.products?.map((ref) => [ref.id, ref])).values()) {
    const lower = stock.get(ref.id)
    if (ref.fromPack === undefined) {
      if (lower) stock.set(ref.id, { ...lower, on: ref.on })
    } else if (cardIds.has(ref.id)) {
      refuse("local", ref.id, "card already defines this product")
    } else {
      const pack =
        rows.packs?.find((p) => p.id === ref.fromPack) ??
        (rows.defaultPack?.id === ref.fromPack ? rows.defaultPack : undefined)
      if (!pack) continue
      if (!picks.has(pack.id)) picks.set(pack.id, standaloneProducts(pack))
      const product = picks.get(pack.id)?.get(ref.id)
      if (product) stock.set(ref.id, { ...product, from: ref.fromPack, on: ref.on, inheritedFrom: lower?.from ?? null })
    }
  }
  const raw = [...stock.values()]
  const asked = raw.map((p) => {
    const text = expand(p.text, names)
    return text === p.text ? p : { ...p, text, rawText: p.text }
  })

  // ───────── entries, the quick inputs, the format keys, the lexicon ─────────
  // `/` joins row and entry, `#` joins entry and section: an entry id holding either is refused; sections mirror card
  // lore's ceiling (8) and non-empty unique `#`-free ids with non-empty text.
  const entryTexts = (e: PackEntry): string[] => [
    ...(e.title !== undefined ? [e.title] : []),
    ...(e.summary !== undefined ? [e.summary] : []),
    e.text,
    ...(e.sections ?? []).flatMap((s) => [...(s.title !== undefined ? [s.title] : []), s.text]),
  ]
  const entryProblem = (e: PackEntry): string | undefined => {
    if (!e.id.trim()) return "an entry id is empty"
    if (e.id.includes("/")) return "an entry id has no /"
    if (e.id.includes("#")) return "an entry id has no #"
    const secs = e.sections ?? []
    if (e.at === "tail" && !fixedPosition(e)) return "tail requires an unsectioned, model-readable always entry"
    if (!e.text.trim() && !secs.length) return "entry text is empty"
    if (secs.length > 8) return `${secs.length} sections (ceiling 8)`
    const seen = new Set<string>()
    for (const s of secs) {
      if (!s.id.trim()) return "a section id is empty"
      if (s.id.includes("#")) return "a section id has no #"
      if (seen.has(s.id)) return `${s.id} is declared twice`
      seen.add(s.id)
      if (!s.text.trim()) return `section ${s.id} text is empty`
    }
    return undefined
  }
  const written = up.flatMap(({ from, row }) =>
    (row.entries ?? []).flatMap((e) => {
      const label = e.title?.trim()
      if (e.enabled === false) {
        omitted.push({
          category: "entry",
          id: e.id,
          ...(label && { label }),
          reason: "disabled",
          preview: e.text,
          source: sourceOf(from, `entries.${e.id}`, {
            label,
            entryId: `${from}/${e.id}`,
            resourceId: `pack:${from}/${e.id}`,
            rawText: e.text,
          }),
        })
        return []
      }
      const why = entryProblem(e)
      if (!why) return [{ ...e, id: `${from}/${e.id}`, from }]
      dropped.push({ from, kind: "entry", id: e.id, why })
      omitted.push({
        category: "entry",
        id: e.id,
        ...(label && { label }),
        reason: "invalid",
        detail: why,
        preview: e.text,
        source: sourceOf(from, `entries.${e.id}`, { ...(label && { label }), entryId: e.id, rawText: e.text }),
      })
      return []
    }),
  )
  const declared = [...new Map(written.map((e) => [e.id, e])).values()]
  const entrySources = Object.fromEntries(
    declared.flatMap((e) => {
      const short = e.id.slice(e.from.length + 1)
      const label = e.title?.trim()
      return [
        [
          e.id,
          sourceOf(e.from, `entries.${short}`, {
            ...(label && { label }),
            entryId: e.id,
            resourceId: `pack:${e.id}`,
            rawText: e.text,
          }),
        ],
        ...(e.sections ?? []).map((s) => {
          const secLabel = s.title?.trim()
          return [
            `${e.id}#${s.id}`,
            sourceOf(e.from, `entries.${short}.sections.${s.id}`, {
              ...(secLabel && { label: secLabel }),
              entryId: e.id,
              sectionId: s.id,
              resourceId: `pack:${e.id}#${s.id}`,
              rawText: s.text,
            }),
          ] as const
        }),
      ]
    }),
  )
  const entries = declared.map((e) => ({
    ...e,
    ...(e.title !== undefined && { title: expand(e.title, names) }),
    ...(e.summary !== undefined && { summary: expand(e.summary, names) }),
    text: expand(e.text, names),
    ...(e.sections && {
      sections: e.sections.map((s) => ({
        ...s,
        ...(s.title !== undefined && { title: expand(s.title, names) }),
        text: expand(s.text, names),
      })),
    }),
  }))
  /** Keyed, the highest rank first and its copy standing: what a menu shows. */
  const menu = <T>(pick: (r: Partial<Layer>) => readonly T[] | undefined, key: (x: T) => string) => {
    const m = new Map<string, Item<T>>()
    for (const { from, row } of down) for (const x of pick(row) ?? []) if (!m.has(key(x))) m.set(key(x), { ...x, from })
    return [...m.values()]
  }
  const allSnippets = menu(
    (r) => r.snippets,
    (s) => s.name,
  )
  const quick = allSnippets.map((s) => ({
    ...s,
    text: expand(s.text, names),
    ...(s.after !== undefined && { after: expand(s.after, names) }),
  }))

  // every text that goes out, or that a client fills and sends: what a player may be asked to name
  const out = [
    ...zone.flatMap((x) => (x.enabled === false ? [] : (x.persona?.text ?? x.text ?? []))),
    ...card.fiction.flatMap((x) => x.text ?? []),
    ...card.greetings.flatMap((g) => [g.text ?? "", g.note ?? ""]),
    ...(card.passages ?? []).flatMap((g) => [g.text ?? "", g.note ?? ""]),
    ...card.lore
      .filter((e) => e.enabled !== false)
      .map(normalizeLore)
      .flatMap((e) => [
        ...(e.title ? [e.title] : []),
        ...(e.summary ? [e.summary] : []),
        ...e.layers,
        ...(e.sections ?? []).flatMap((s) => [s.title ?? "", s.text]),
      ]),
    ...written.flatMap(entryTexts),
    ...card.guard,
    ...(card.rules.readouts ?? []).flatMap((q) => [q.text, ...q.options.map((o) => o.text)]),
    ...raw.map((p) => p.text),
    ...allSnippets.flatMap((s) => [s.text, s.after ?? ""]),
  ]
  const standing: Slotted[] = []
  const tailEntries: typeof frameEntries = []
  for (const { from } of up) {
    const place = (
      at: "head" | "tail" | undefined,
      id: string,
      text: string,
      label: string | undefined,
      source: SourceRef,
    ) => {
      if (!at || !text.trim()) return
      if (at === "tail") tailEntries.push({ item: { id, text, label, at, from }, source })
      else standing.push({ role: "system", text, label, source })
    }
    if (from === "card") {
      for (const raw of card.lore) {
        const e = normalizeLore(raw)
        const source = sourceOf(from, "lore." + e.id, {
          entryId: e.id,
          resourceId: "card:" + e.id,
          rawText: e.layers[0],
        })
        if (e.enabled === false) omitted.push({ category: "entry", id: e.id, reason: "disabled", source })
        if (e.position) place(e.position, e.id, expand(e.layers[0], names), e.title && expand(e.title, names), source)
      }
    } else {
      for (const e of entries.filter((e) => e.from === from))
        place(fixedPosition(e), e.id, e.text, e.title, entrySources[e.id])
    }
  }
  return {
    resolved: {
      standing,
      frame: frameEntries.map((x) => x.item),
      tail: tailEntries.map((x) => x.item),
      products: asked,
      cardProducts: [...cardIds],
      entries,
      lexicon: menu(
        (r) => r.lexicon,
        (e) => e.pattern,
      ),
      snippets: quick,
      format: menu(
        (r) => r.format,
        (f) => f.label,
      ),
      names,
      holes: unfilled(out.join("\n"), names).filter((k) => k !== "user" || value.pov !== "none"),
      switches: {
        value,
        sentences,
        active,
        ...(active.pov && { effectivePovLine: active.pov.text }),
      },
      dropped,
    },
    omitted,
    sources: {
      frame: frameEntries.map((x) => x.source),
      tail: tailEntries.map((x) => x.source),
      entries: entrySources,
    },
  }
}

/** The one place a layer is merged. Pure; called once per request; never throws for a player's row. */
export const resolve = (card: Card, rows: Rows): Resolved => resolveWithTrace(card, rows).resolved

/** The effective catalogs in force for `card` and `rows` (first round: the card's own). */
export const catalogsOf = (card: Card, _rows: Rows = {}): readonly Catalog[] => card.catalogs ?? []

/** Standing context is assembled server-side; previews expose authored product and switch text. */
export const shown = (resolved: Resolved) => {
  const { standing: _standing, cardProducts: _cardProducts, frame, ...view } = resolved
  return {
    ...view,
    frame: frame.map((item) =>
      item.from === "card" && item.persona ? { ...item, persona: { name: item.persona.name } } : item,
    ),
  }
}
