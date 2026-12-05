import type { CardId } from "./ids.ts"
// A card worked once per version (`PreparedCard`), and one request's world on it (`Assembly`): the card under the
// player's rows, merged once, with the keys that say what two assemblies share (settlement: `mechanicsKey`; the
// timeline: `timelineKey`). Pure values. session.ts stands every turn and read on one; the shelf (server shelf.ts) keeps
// the prepared form of the cards it holds; preview.ts assembles the same way a turn does.
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { canonicalJson } from "./canonical-json.ts"
import { activeLore, loreLayers, makeCard, shownGreeting, type Card, type Rpg, type ShownGreeting } from "./card.ts"
import type { State as Paths } from "./cond.ts"
import { gateOf } from "./derived.ts"
import { catalogsOf, resolve, resolveWithTrace, type Resolved, type ResolvedTrace, type Rows } from "./layer.ts"
import { makeLore, namedLore, type Lore } from "./lore.ts"
import { expand } from "./names.ts"
import type { Catalog, Product } from "./product.ts"
import { tokens } from "./tokens.ts"
import { compileCardViews } from "./view-template.ts"
import type { CompiledView } from "./view-shell.ts"

/** What a card is, read off its structure: the harness's closed vocabulary (the
 *  player's own filing words are `Local.tags`, #133). `mode` is the default channel; each flag is whether the card has that mechanism (a
 *  visible field, an action, a readout, a lore entry, more than one opening); `tokens` is what the card's own text
 *  costs each turn, estimated (tokens.ts): the persona, fixed entries and fiction, as if all held. The keys are
 *  identifiers; a client draws them in its own words. Feeds both GET /cards rows and `cardView`. */
export const facets = (card: Card, personaLines = [card.persona?.name, card.persona?.text].filter(Boolean)) => ({
  hasPlayerCharacter: card.hasPlayerCharacter !== false,
  fields: card.rules.fields.some((f) => !f.hidden),
  actions: card.rules.actions.length > 0,
  readouts: !!card.rules.readouts?.length,
  lore: card.lore.length > 0,
  openings: card.greetings.length > 1,
  tokens: tokens(
    [
      ...personaLines,
      ...card.fiction.map((f) => f.text ?? ""),
      ...activeLore(card)
        .filter((e) => e.position)
        .flatMap((e) => e.layers),
    ].join("\n"),
  ),
})
export type Facets = ReturnType<typeof facets>

const digest = (value: unknown) => bytesToHex(sha256(utf8ToBytes(canonicalJson(value))))
const cardMeta = (card: Card) => {
  const f = facets(card) // once: the shelf row's facets and the head size are the same reading
  return {
    id: card.id,
    title: card.title ?? card.id,
    summary: card.summary,
    creator: card.creator, // the author's three facts about the card, for the card page
    version: card.version,
    source: card.source,
    heading: card.heading,
    hasPlayerCharacter: f.hasPlayerCharacter,
    director: !!card.director,
    guard: card.guard.length,
    lore: { entries: card.lore.length, layers: card.lore.reduce((n, e) => n + loreLayers(e).length, 0) }, // the card's size; what is readable now is on the node
    tokens: { head: f.tokens }, // what the card's own text costs each turn, estimated (`facets`)
    facets: f, // what the card is: the shelf's `#facet` filter, the same function GET /cards rows read
  } // leaves as JSON, which drops undefined
}
export type CardMeta = ReturnType<typeof cardMeta>
/** The fiction's modules without their text: id, shown name, and the state condition that makes one a variant. */
export type ShownFiction = Pick<Card["fiction"][number], "id" | "label" | "when">

/** One version of a card, worked once: everything that reads the card alone and not the player's rows. The shelf keeps
 *  one per card it holds (server shelf.ts); a session and `cardView` read it instead of working the card again. `bytes`
 *  is the stored JSON's length, what the shelf's cache weighs it by. */
export interface PreparedCard {
  readonly card: Card
  readonly bytes: number
  readonly meta: CardMeta // `facets` and the head size included
  readonly greetings: readonly ShownGreeting[]
  readonly fiction: readonly ShownFiction[]
  readonly views: readonly CompiledView[]
  readonly rpg: Rpg
  readonly activeLore: ReturnType<typeof activeLore> // normalized: layers, unlock and offer filled
  readonly cardMechanicsKey: string // the card's rules, world products and catalogs: what settlement reads off it
}
const isPrepared = (x: Card | PreparedCard): x is PreparedCard => "cardMechanicsKey" in x
/** A prepared card as given, or a card prepared on the spot (weighed 0: it is in no cache). */
export const preparedOf = (card: Card | PreparedCard): PreparedCard => (isPrepared(card) ? card : prepareCard(card, 0))
/** A card prepared; with `previous` (an earlier version of the same card), what is unchanged is taken from it: the
 *  compiled views when the views are the same, the rules engine when the mechanics are. */
export const prepareCard = (card: Card, bytes: number, previous?: PreparedCard): PreparedCard => {
  const cardMechanicsKey = digest({
    rules: card.rules,
    world: (card.products ?? []).filter((p) => p.role === "world"),
    catalogs: card.catalogs ?? [],
  })
  const sameViews = previous && canonicalJson(previous.card.views ?? []) === canonicalJson(card.views ?? [])
  return {
    card,
    bytes,
    meta: cardMeta(card),
    greetings: card.greetings.map(shownGreeting),
    fiction: card.fiction.map(({ id, label, when }) => ({ id, label, when })),
    views: sameViews ? previous.views : compileCardViews(card.views),
    rpg: previous?.cardMechanicsKey === cardMechanicsKey ? previous.rpg : makeCard(card.rules),
    activeLore: activeLore(card),
    cardMechanicsKey,
  }
}

/** One request's world: a prepared card under the player's rows as they stand, merged once (layer.ts), its lore engine
 *  and names, and the keys that say what it shares with another. A value: a turn holds the one it began with from lookup
 *  to record, and a toggle or a card edit meanwhile makes a new one beside it. */
export interface Assembly {
  readonly prepared: PreparedCard
  readonly rows: Rows
  readonly trace: ResolvedTrace
  readonly resolved: Resolved
  readonly lore: Lore<Paths, readonly string[]>
  readonly packNames: Readonly<Record<string, string>>
  readonly packTitles: Readonly<Record<string, string>> // `packTitles`
  readonly catalogs: readonly Catalog[]
  readonly mechanicsKey: string // equal keys settle every turn alike (derived.ts `settledFor`)
  readonly timelineKey: string // equal keys project every node alike (`timelineKey`); worked when first read
}
export const assemble = (prepared: PreparedCard, rows: Rows, cardId: CardId = prepared.card.id): Assembly => {
  const { card } = prepared
  const trace = resolveWithTrace(card, rows, { cardId })
  const resolved = trace.resolved
  // Pack resources bypass the story disclosure engine, so a same-named Pack can never unlock card lore.
  const lore = makeLore<Paths, readonly string[]>(
    namedLore(
      prepared.activeLore.map((e) => ({ ...e, source: "card" as const, ...gateOf(e.id, e.offer) })),
      resolved.names,
    ),
  )
  const catalogs = catalogsOf(card, rows)
  const ownCatalogs = catalogs === card.catalogs || (!card.catalogs?.length && !catalogs.length)
  const otherWorld = resolved.products.filter((p) => p.role === "world" && p.from !== "card")
  let key: string | undefined
  return {
    prepared,
    rows,
    trace,
    resolved,
    lore,
    packNames: rows.pack ? { [rows.pack.id]: rows.pack.name } : {},
    packTitles: packTitles(rows, resolved.names),
    catalogs,
    mechanicsKey:
      ownCatalogs && !otherWorld.length
        ? prepared.cardMechanicsKey
        : digest({ card: prepared.cardMechanicsKey, world: otherWorld, catalogs }),
    get timelineKey() {
      return (key ??= timelineKey(card, rows, resolved))
    },
  }
}
/** The title of every entry of the mounted pack, enabled or not, by the `<pack>/<entry>` id an invocation names, with
 *  the names in force: what an invoked pack face's chip on a past turn is called (`toTimeline`). Read off the raw
 *  rows, never `Resolved.entries` (enabled entries only), so turning an entry off does not blank its history. */
export const packTitles = (rows: Rows, names: Resolved["names"]): Readonly<Record<string, string>> =>
  Object.fromEntries(
    (rows.pack?.entries ?? []).flatMap((e) =>
      e.title === undefined ? [] : [[`${rows.pack!.id}/${e.id}`, expand(e.title, names).trim()]],
    ),
  )

/** Media bindings read a product's shape (media.ts `projectNodeMedia`), whatever its role: a bound chronicle stays. */
const mediaBound = (card: Card) =>
  new Set([
    ...(card.media?.illustrations ?? []).map((b) => b.product),
    ...(card.media?.bgm ? [card.media.bgm.product] : []),
  ])
/** A product as the timeline reads it: everything but the wording and the asking. Each stripped field is unread by
 *  `toTimeline` and what it calls (projection.ts `timelineNode`, media.ts, view-bindings.ts, derived.ts `node` /
 *  `state` / `context`); they read `id`, `role`, `shape` and a world product's `initial`. */
const timelineProduct = <P extends Product & { from?: string; rawText?: string }>(p: P) => {
  const {
    on: _on,
    text: _text,
    label: _label,
    trigger: _trigger,
    surface: _surface,
    judge: _judge,
    fold: _fold,
    feed: _feed,
    recall: _recall,
    from: _from,
    rawText: _rawText,
    ...kept
  } = p
  return kept
}
const timelineProducts = (products: readonly (Product & { from?: string })[] | undefined, bound: ReadonlySet<string>) =>
  products?.filter((p) => p.role !== "chronicle" || bound.has(p.id)).map(timelineProduct)

/** What decides `timeline()` for a card under the player's rows, as an opaque digest: two equal keys project every node
 *  the same, so a client compares keys with `===` and re-reads nodes only when they differ (`CardView.timelineKey`).
 *  Subtractive: the whole effective input (the card, the resolved layer, the raw pack entries' titles) goes in, less
 *  the fields shown to reach no projection: prompt text (the card's own words, the lore's text, the frame, standing
 *  text, lexicon, quick inputs, format keys), the asking of products (`timelineProduct`), chronicle products no media
 *  binding reads, and the resolved pack entries, whose only reader is the chip title, given by `packTitles`. A field
 *  not listed here stays in: one kept needlessly costs a node read, one stripped wrongly leaves a stale timeline. */
export const timelineKey = (card: Card, rows: Rows, resolved: Resolved = resolve(card, rows)): string => {
  const bound = mediaBound(card)
  const {
    title: _title,
    summary: _summary,
    creator: _creator,
    version: _version,
    source: _source,
    persona: _persona, // reaches the timeline as `names.user`, which stays
    fiction: _fiction,
    greetings: _greetings, // an opening's effects are on its turn
    passages: _passages, // a passage is its turn
    director: _director,
    guard: _guard,
    lexicon: _cardLexicon, // read only into the resolved layer's lexicon, stripped below
    lore,
    products,
    ...cardKept
  } = card
  const {
    standing: _standing,
    frame: _frame,
    tail: _tail,
    lexicon: _lexicon,
    polish: _polish,
    snippets: _snippets,
    format: _format,
    dropped: _dropped,
    holes: _holes,
    entries: _entries,
    products: layerProducts,
    ...layerKept
  } = resolved
  return bytesToHex(
    sha256(
      utf8ToBytes(
        canonicalJson({
          card: {
            ...cardKept,
            lore: lore.map(
              ({ title: _t, summary: _s, judge: _j, text: _x, layers: _l, sections: _c, ...kept }) => kept, // the gate's inputs stay
            ),
            products: timelineProducts(products, bound),
          },
          layer: { ...layerKept, products: timelineProducts(layerProducts, bound) },
          packTitles: packTitles(rows, resolved.names),
        }),
      ),
    ),
  )
}
