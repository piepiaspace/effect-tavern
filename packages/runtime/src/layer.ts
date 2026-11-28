// Resolve the authored rows in a single order: default pack, card, mounted packs, local.
import { entryFields, fixedPosition, checkContextPolicies } from "./lore.ts"
import { Schema } from "effect"
import { normalizeLore, type Card } from "./card.ts"
import { Format, Fragment, Snippet, Writing, head, type Slotted } from "./fragment.ts"
import type { State } from "./cond.ts"
import { expand, nameOk, Names, unfilled } from "./names.ts"
import { Entry as LexiconEntry } from "./polish.ts"
import { ProductPatch, validate, type Catalog, type Product } from "./product.ts"
import { sourceKindFrom, type OmittedItem, type SourceRef } from "./trace.ts"

export const PackEntry = Schema.Struct({ ...entryFields, text: Schema.String })
export type PackEntry = typeof PackEntry.Type
export const Layer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  switches: Schema.optionalKey(Writing), // compiled to `pov` / `verbosity` in rank order
  products: Schema.optionalKey(Schema.Array(ProductPatch)), // a new id whole (`locked`), an id below patched by label, text, on and trigger
  entries: Schema.optionalKey(Schema.Array(PackEntry)), // indexed as `<row>/<entry>`: one layer, no Cond
  lexicon: Schema.optionalKey(Schema.Array(LexiconEntry)),
  snippets: Schema.optionalKey(Schema.Array(Snippet)),
  format: Schema.optionalKey(Schema.Array(Format)),
  names: Schema.optionalKey(Names),
})
export type Layer = typeof Layer.Type
/** This player on this card: one row a card. `persona` is the pick a new story takes (a persona's id, null: none, absent:
 *  the install's default, server library.ts `personaFor`); a story's own pick is its row's. */
export const Local = Schema.Struct({
  ...Layer.fields,
  card: Schema.String,
  mounts: Schema.optionalKey(Schema.Array(Schema.String)), // the packs on this card, in mount order
  persona: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)), // the player's filing words (#133); the harness never reads, generates or translates them
})
export type Local = typeof Local.Type

/** A row as a player may store it: single-layer prompt entries; a product without Cond, recall or initial value,
 *  never world state (role theater or chronicle, shape text or list, fold latest or append). */
const decodeEntry = Schema.decodeUnknownSync(PackEntry)
export const locked = <R extends Layer>(r: R): R => ({
  ...r,
  ...(r.entries && { entries: r.entries.map((e) => decodeEntry(e)) }),
  ...(r.products && {
    products: r.products.map(({ id, label, text, on, trigger, role, shape, fold, feed, surface }) => ({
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
    })),
  }),
})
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
export const decodeLocal = (u: unknown): Local => {
  checkEntries(u)
  return locked(decodeLocalRow(u))
}

// The sentence each writing switch value compiles to, by id `switch.<key>.<value>`; a client shows it as the value's
// title (`Resolved.switches.sentences`).
export const SWITCH_SENTENCES: Readonly<Record<string, string>> = {
  "switch.pov.first": "用第一人称「我」写玩家。",
  "switch.pov.second": "用第二人称「你」写玩家。",
  "switch.pov.third": "用玩家角色的名字、以第三人称写玩家。",
  "switch.pov.none": "故事中没有固定的玩家角色，根据本轮输入自然推进叙事。",
  "switch.echo.true": "开头可先用一句转述玩家本轮的言行，再写对方的反应。",
  "switch.echo.false": "不要转述或扩写玩家本轮已输入的话，直接从对方或周遭的反应写起。",
  "switch.agency.strict": "只承接玩家已给出的言行，不要替玩家扩写未说出口的话、未声明的动作或下一步决定。",
  "switch.agency.free": "可以替玩家续写言行与决定，像合写一部小说那样推进。",
  "switch.verbosity.concise": "每轮篇幅简短，一两段，点到即止。",
  "switch.verbosity.medium": "每轮三四段，写到对方的反应落定为止。",
  "switch.verbosity.detailed": "每轮篇幅从容，把动作、神态与周遭风物写足。",
}

// ───────── resolve ─────────
export interface Rows {
  defaultPack?: Layer | undefined // the install's default pack: below the card (unless mounted here)
  packs?: readonly Layer[] | undefined // the library; `local.mounts` says which stand here, and in what order
  local?: Local | undefined
  // `yields`: worn by inheritance (the install's default), not picked: its text leaves a `persona` slot the card writes
  // alone and its name is the lowest `user`, under the card's and the player's own
  persona?: { id?: string; name: string; text: string; yields?: boolean } | null | undefined
}
export type From = string // "card" | "local" | a pack's id
export type Item<T> = T & { from: From; compiled?: true; persona?: true; unasked?: true }
export interface Resolved {
  standing: Slotted[] // fixed entry bodies shared by every stage
  frame: Item<Fragment>[] // effective persona and compiled writing switches
  tail: Item<Fragment>[]
  products: Item<Product>[] // `on` decided; the question filled, or a player's `unasked` with its raw text when it does not fill
  entries: Item<PackEntry>[] // the lookup index's player-layer entries
  lexicon: Item<LexiconEntry>[] // keyed by pattern, the highest rank's copy standing (enabled: false switches off a lower rank's)
  snippets: Item<Snippet>[]
  format: Item<Format>[]
  names: Names
  holes: string[] // the holes nothing fills yet, in order of first appearance
  switches: {
    value: Writing
    sentences: Readonly<Record<string, string>> // by id, `switch.<key>.<value>`
    effectivePovLine?: string
    taken: { pov: From | null; verbosity: From | null } // who holds the slot; the frame item says whether it is compiled
  }
  // what the locks refused, nothing throws: a client words it by `kind` (one per lock), `why` is the CLI's and the tests'
  dropped: { from: From; kind: "name" | "product" | "entry"; id: string; why: string }[]
}

/** The switches as slot fragments: `pov` (pov, echo, agency; the last two drop when there is no player in the fiction)
 *  and `verbosity`. */
const line = (k: string, v: string | boolean) => SWITCH_SENTENCES[`switch.${k}.${String(v)}`]
const povLineOf = (w: Writing) => w.povText?.trim() || (w.pov ? line("pov", w.pov) : undefined)
const compile = (w: Writing): Fragment[] => {
  const povLine = povLineOf(w)
  const pov = [
    povLine,
    w.pov !== "none" && w.echo !== undefined && line("echo", w.echo),
    w.pov !== "none" && w.agency && line("agency", w.agency),
  ].filter((x): x is string => typeof x === "string")
  return [
    ...(pov.length || w.pov === "custom" ? [{ id: "pov", text: pov.join("") }] : []),
    ...(w.verbosity ? [{ id: "verbosity", text: line("verbosity", w.verbosity) }] : []),
  ]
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
  const mine: { from: From; row: Layer }[] = [
    ...mounts.flatMap((id) => {
      const p = rows.packs?.find((x) => x.id === id) ?? (def?.id === id ? def : undefined)
      return p ? [{ from: p.id, row: locked(p) }] : []
    }),
    ...(local ? [{ from: "local", row: locked(local) }] : []),
  ]
  const cardRow: Partial<Layer> = {
    ...((card.pov || card.povText?.trim()) && {
      switches: {
        ...(card.pov && { pov: card.pov }),
        ...(card.povText?.trim() && { povText: card.povText.trim() }),
      },
    }),
    ...(card.names && { names: card.names }),
    ...(card.lexicon && { lexicon: card.lexicon }),
  }
  const up: { from: From; row: Partial<Layer> }[] = [...(base ? [base] : []), { from: "card", row: cardRow }, ...mine]
  return { base, mine, up }
}
function mergeSwitches(up: readonly { from: From; row: Partial<Layer> }[]) {
  let value: Writing = {}
  const owners = { pov: null, verbosity: null } as Record<"pov" | "verbosity", From | null>
  for (const { from, row } of up) {
    const w = row.switches
    if (!w) continue
    if (w.pov !== undefined) {
      const { povText: _, ...rest } = value
      value = rest
    }
    value = { ...value, ...w }
    if (w.pov !== undefined || w.echo !== undefined || w.agency !== undefined || w.povText !== undefined)
      owners.pov = from
    if (w.verbosity !== undefined) owners.verbosity = from
  }
  return { value, owners }
}
export function effectivePov(card: Card, rows: Rows) {
  return mergeSwitches(authorRows(card, rows).up).value.pov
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

  const { value, owners } = mergeSwitches(up)

  // ───────── names ─────────
  const pairs: [string, string][] = []
  const name = (from: From, k: string, v: string) => {
    if (nameOk(v)) pairs.push([k, v])
    else {
      const why = "a name is one line with no {{"
      dropped.push({ from, kind: "name", id: k, why })
      omitted.push({
        category: "name",
        id: k,
        reason: "invalid",
        detail: why,
        preview: v,
        source: sourceOf(from, `names.${k}`, { label: k, rawText: v }),
      })
    }
  }
  if (rows.persona?.yields && value.pov !== "none") name("local", "user", rows.persona.name)
  for (const { from, row } of up) for (const [k, v] of Object.entries(row.names ?? {})) name(from, k, v)
  if (rows.persona && !rows.persona.yields) name("local", "user", rows.persona.name)
  const names: Names = Object.fromEntries(pairs)

  const zoneTracked: { item: Item<Fragment>; source: SourceRef }[] = compile(value)
    .filter((f) => f.text)
    .map((f) => {
      const from = owners[f.id as keyof typeof owners]!
      return {
        item: { ...f, from, compiled: true },
        source: sourceOf(from, "switches." + f.id, { label: f.id, rawText: f.text }),
      }
    })
  const worn = rows.persona
  const useCard = (!worn || worn.yields) && value.pov !== "none" && !!card.persona?.trim() && worn !== null
  const persona = useCard ? card.persona : worn && (!worn.yields || value.pov !== "none") ? worn.text : undefined
  if (persona?.trim()) {
    const from = useCard ? "card" : "local"
    zoneTracked.push({
      item: { id: "persona", label: "persona", text: persona, from, persona: true },
      source: sourceOf(from, "persona", {
        rawText: persona,
        ...(useCard ? {} : { personaId, personaName: worn?.name }),
      }),
    })
  }
  const zone = zoneTracked.map((z) => z.item)
  const frameEntries = zoneTracked.flatMap((entry) => {
    const x = entry.item
    if (!x.text) return [entry]
    const text = expand(x.text, names, x.from)
    if (text === undefined) {
      // A custom perspective can have holes; the echo and agency sentences compiled beside it hold none.
      const custom = x.compiled && x.id === "pov" && value.povText?.trim() ? value.povText.trim() : undefined
      const missingCustom = custom && unfilled(custom, names).length > 0 ? custom : undefined
      const raw = missingCustom ?? x.text
      omitted.push({
        category: x.compiled ? "switch" : "frame",
        id: x.id,
        ...(x.label && { label: x.label }),
        reason: "unfilled_hole",
        missingHoles: unfilled(raw, names),
        preview: raw,
        source: { ...entry.source, rawText: raw },
      })
      if (!missingCustom) return []
      const remaining = x.text.slice(missingCustom.length)
      const switches = expand(remaining, names, x.from)
      if (!switches) return []
      return [{ item: { ...x, text: switches }, source: { ...entry.source, rawText: remaining } }]
    }
    return [{ item: { ...x, text }, source: entry.source }]
  })
  // ───────── products: a player row's whole or patched by rank, the card's over the default pack's ─────────
  const stock = new Map<string, Item<Product>>()
  const refuse = (from: From, id: string, why: string, label?: string) => {
    dropped.push({ from, kind: "product", id, why })
    omitted.push({
      category: "product",
      id,
      reason: "invalid",
      detail: why,
      source: sourceOf(from, `products.${id}`, { label: label ?? id }),
    })
  }
  /** A player's product stands only valid: an invalid one is refused and what stood before stays. */
  const tryStock = (p: Partial<Product> & { id: string; from: From }, from: From) => {
    try {
      stock.set(p.id, validate(p) as Item<Product>)
    } catch (e) {
      refuse(from, p.id, e instanceof Error ? e.message : String(e), p.label)
    }
  }
  /** A toggle on an id nobody below declares says nothing about this card (a pack's `people` on a card without it). */
  const toggleOnly = (p: { id: string }) => Object.keys(p).every((k) => k === "id" || k === "on" || k === "trigger")
  /** A player row's entry: over a card-declared id, label, text, on and trigger alone (the structure is the card's);
   *  over a player-declared id, a whole declaration replaces the structure (already `locked`), a partial patch updates
   *  label/text/on/trigger; a new id declared whole as `locked` let it, by default a narrate 小剧场, dropped without text.
   *  The author of the question that stands is `from`: a toggle or a label changes nothing the card wrote (`shown` strips
   *  a card's text by it). */
  const cardIds = new Set<string>()
  const whole = (p: ProductPatch) => p.text !== undefined && p.shape !== undefined && p.role !== undefined
  const patched = (from: From, p: ProductPatch) => {
    const was = stock.get(p.id)
    if (was) {
      if (!cardIds.has(p.id) && whole(p)) {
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
    else if (p.text === undefined) refuse(from, p.id, "a new product needs text", p.label)
    else tryStock({ role: "theater", shape: { kind: "text" }, ...p, from }, from)
  }
  // the default pack's toggle on a card's own product: the card's `on`, when it writes one, goes over it
  const under = new Map<string, boolean>()
  for (const p of base?.row.products ?? [])
    if (toggleOnly(p) && p.on !== undefined && card.products?.some((c) => c.id === p.id)) under.set(p.id, p.on)
    else patched(base!.from, p)
  for (const p of card.products ?? []) {
    const was = stock.get(p.id)
    const on = under.get(p.id)
    // the card's whole product stands on its own (its error fails the session at open); only a toggle-only defaultPack patch holds
    if (whole(p)) {
      cardIds.add(p.id)
      stock.set(p.id, validate({ ...(on !== undefined && { on }), ...p, from: "card" }))
    } else if (!was) {
      const why = "no lower rank declares this product"
      omitted.push({
        category: "product",
        id: p.id,
        reason: "invalid",
        detail: why,
        source: sourceOf("card", `products.${p.id}`, { label: p.label ?? p.id }),
      })
    } else
      try {
        stock.set(p.id, validate({ ...was, ...p, from: "card" }))
        cardIds.add(p.id)
      } catch (e) {
        omitted.push({
          category: "product",
          id: p.id,
          reason: "invalid",
          detail: e instanceof Error ? e.message : String(e),
          source: sourceOf("card", `products.${p.id}`, { label: p.label ?? p.id }),
        })
      }
  }
  for (const { from, row } of mine) for (const p of row.products ?? []) patched(from, p)
  const raw = [...stock.values()]
  const asked = raw.map((p) => {
    const text = expand(p.text, names, p.from)
    return text === undefined ? { ...p, unasked: true as const } : { ...p, text }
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
  const entries = declared.flatMap((e) => {
    const title = e.title === undefined ? undefined : expand(e.title, names, e.from)
    const summary = e.summary === undefined ? undefined : expand(e.summary, names, e.from)
    const text = expand(e.text, names, e.from)
    const sections = e.sections?.map((s) => ({
      id: s.id,
      title: s.title === undefined ? undefined : expand(s.title, names, e.from),
      text: expand(s.text, names, e.from),
    }))
    const ok =
      (e.title === undefined || title !== undefined) &&
      (e.summary === undefined || summary !== undefined) &&
      text !== undefined &&
      (sections ?? []).every(
        (s, i) => (e.sections![i].title === undefined || s.title !== undefined) && s.text !== undefined,
      )
    if (ok)
      return [
        {
          ...e,
          ...(title !== undefined && { title }),
          ...(summary !== undefined && { summary }),
          text: text,
          ...(sections !== undefined && {
            sections: sections.map((s) => ({
              id: s.id,
              ...(s.title !== undefined && { title: s.title }),
              text: s.text!,
            })),
          }),
        },
      ]
    const label = e.title?.trim()
    omitted.push({
      category: "entry",
      id: e.id,
      ...(label && { label }),
      reason: "unfilled_hole",
      missingHoles: unfilled(entryTexts(e).join("\n"), names),
      preview: e.text,
      source: entrySources[e.id],
    })
    return []
  })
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
  const quick = allSnippets.flatMap((s) => {
    const text = expand(s.text, names, s.from)
    const after = s.after === undefined ? undefined : expand(s.after, names, s.from)
    if (text === undefined || (s.after !== undefined && after === undefined)) return []
    return [{ ...s, text, ...(after !== undefined && { after }) }]
  })

  // every text that goes out, or that a client fills and sends: what a player may be asked to name
  const out = [
    ...zone.flatMap((x) => (x.enabled === false ? [] : (x.text ?? []))),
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
  const compiledPov = frameEntries.find(({ item }) => item.id === "pov" && item.compiled)
  const povLine = povLineOf(value)
  const effectivePovLine = compiledPov && povLine ? expand(povLine, names, compiledPov.item.from) : undefined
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
        if (e.position)
          place(e.position, e.id, expand(e.layers[0], names, from)!, e.title && expand(e.title, names, from), source)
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
      holes: unfilled(out.join("\n"), names),
      switches: {
        value,
        sentences: SWITCH_SENTENCES,
        ...(effectivePovLine && { effectivePovLine }),
        taken: { pov: compiledPov?.item.from ?? null, verbosity: owners.verbosity },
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

/** A resolved layer as it leaves the server: a card's item goes without its text, a card's lexicon entry goes whole (the
 *  pattern is the text, and a ban is a prompt, to a player too). */
export const shown = (r: Resolved) => {
  const bare = <T extends { from: From; text?: string }>(x: T) => {
    if (x.from !== "card") return x
    const { text: _, ...rest } = x
    return rest
  }
  const { standing: _, ...rest } = r
  return {
    ...rest,
    frame: r.frame.map(bare),
    tail: r.tail.map(bare),
    products: r.products.map(bare),
  }
}
