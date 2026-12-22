import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { canonicalJson } from "./canonical-json.ts"
import { activeLore, loreLayers, shownGreeting, type Card, type ShownGreeting } from "./card.ts"
import type { State as Paths } from "./cond.ts"
import { gateOf } from "./derived.ts"
import type { CardId } from "./ids.ts"
import { catalogsOf, resolve, resolveWithTrace, type Resolved, type ResolvedTrace, type Rows } from "./layer.ts"
import { makeLore, namedLore, type Lore } from "./lore.ts"
import { indexMedia, type MediaIndex } from "./media.ts"
import { expand } from "./names.ts"
import { cardLogicSource, compileState, StateError, type CompiledState } from "./state.ts"
import { compileCardLogic, logicExports, type CompiledLogic, type PureInvoker } from "./state-check.ts"
import type { Catalog, Theater } from "./theater.ts"
import { tokens } from "./tokens.ts"
import type { ViewSpec } from "./frontend/schema.ts"

export const facets = (
  card: Card,
  personaLines = [card.persona?.name, card.persona?.text].filter(Boolean),
  compiled: CompiledState = compileState(card.state),
  logic?: CompiledLogic,
) => ({
  hasPlayerCharacter: card.hasPlayerCharacter !== false,
  fields: compiled.listFields().some((f) => !f.annotations.hidden),
  logic: !!card.logic,
  ...(logic && { exports: logicExports(logic) }),
  theaters: !!card.theaters?.length,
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

const cardMeta = (card: Card, compiled: CompiledState, logic?: CompiledLogic) => {
  const f = facets(card, undefined, compiled, logic)
  return {
    id: card.id,
    title: card.title ?? card.id,
    summary: card.summary,
    creator: card.creator,
    version: card.version,
    source: card.source,
    heading: card.heading,
    hasPlayerCharacter: f.hasPlayerCharacter,
    guard: card.guard.length,
    lore: { entries: card.lore.length, layers: card.lore.reduce((n, e) => n + loreLayers(e).length, 0) },
    tokens: { head: f.tokens },
    facets: f,
  }
}
export type CardMeta = ReturnType<typeof cardMeta>
export type ShownFiction = Pick<Card["fiction"][number], "id" | "label" | "when">

export interface PreparedCard {
  readonly card: Card
  readonly bytes: number
  readonly meta: CardMeta
  readonly greetings: readonly ShownGreeting[]
  readonly fiction: readonly ShownFiction[]
  readonly views: readonly ViewSpec[]
  readonly state: CompiledState
  readonly logic?: CompiledLogic
  readonly activeLore: ReturnType<typeof activeLore>
  readonly cardMechanicsKey: string
}

const isPrepared = (x: Card | PreparedCard): x is PreparedCard => "cardMechanicsKey" in x

export const preparedOf = (
  card: Card | PreparedCard,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
): PreparedCard => (isPrepared(card) ? card : prepareCard(card, 0, undefined, options))

export const prepareCard = (
  card: Card,
  bytes: number,
  previous?: PreparedCard,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
): PreparedCard => {
  const cardMechanicsKey = digest({
    state: card.state,
    logic: card.logic,
    over: card.over,
    catalogs: card.catalogs ?? [],
  })
  const sameMechanics = previous?.cardMechanicsKey === cardMechanicsKey
  const logic =
    sameMechanics && previous.logic
      ? previous.logic
      : card.logic
        ? (() => {
            if (!options?.preparePure) {
              throw new StateError({ message: "card.logic requires a sandbox runtime (preparePure)", path: "logic" })
            }
            return compileCardLogic(cardLogicSource(card.logic), options.preparePure)
          })()
        : undefined
  const state = sameMechanics ? previous.state : compileState(card.state)
  return {
    card,
    bytes,
    meta: cardMeta(card, state, logic),
    greetings: card.greetings.map(shownGreeting),
    fiction: card.fiction.map(({ id, label, when }) => ({ id, label, when })),
    views: card.views ?? [],
    state,
    ...(logic ? { logic } : {}),
    activeLore: activeLore(card),
    cardMechanicsKey,
  }
}

export interface Assembly {
  readonly prepared: PreparedCard
  readonly rows: Rows
  readonly trace: ResolvedTrace
  readonly resolved: Resolved
  readonly lore: Lore<Paths, readonly string[]>
  readonly packNames: Readonly<Record<string, string>>
  readonly packTitles: Readonly<Record<string, string>>
  readonly catalogs: readonly Catalog[]
  readonly mediaIndex: MediaIndex
  readonly mechanicsKey: string
  readonly timelineKey: string
}

export const assemble = (prepared: PreparedCard, rows: Rows, cardId: CardId = prepared.card.id): Assembly => {
  const { card } = prepared
  const trace = resolveWithTrace(card, rows, { cardId })
  const resolved = trace.resolved
  const lore = makeLore<Paths, readonly string[]>(
    namedLore(
      prepared.activeLore.map((e) => ({ ...e, source: "card" as const, ...gateOf(e) })),
      resolved.names,
    ),
  )
  const catalogs = catalogsOf(card, rows)
  const ownCatalogs = catalogs === card.catalogs || (!card.catalogs?.length && !catalogs.length)
  let key: string | undefined
  let mediaIdx: MediaIndex | undefined
  return {
    prepared,
    rows,
    trace,
    resolved,
    lore,
    packNames: rows.pack ? { [rows.pack.id]: rows.pack.name } : {},
    packTitles: packTitles(rows, resolved.names),
    catalogs,
    get mediaIndex() {
      return (mediaIdx ??= indexMedia(resolved.theaters, catalogs))
    },
    mechanicsKey: ownCatalogs ? prepared.cardMechanicsKey : digest({ card: prepared.cardMechanicsKey, catalogs }),
    get timelineKey() {
      return (key ??= timelineKey(card, rows, resolved))
    },
  }
}

export const packTitles = (rows: Rows, names: Resolved["names"]): Readonly<Record<string, string>> =>
  Object.fromEntries(
    (rows.pack?.entries ?? []).flatMap((e) =>
      e.title === undefined ? [] : [[`${rows.pack!.id}/${e.id}`, expand(e.title, names).trim()]],
    ),
  )

const timelineTheater = (t: Theater) => ({
  id: t.id,
  schema: t.schema,
  when: t.when,
  surface: t.surface,
})

export const timelineKey = (card: Card, rows: Rows, resolved: Resolved = resolve(card, rows)): string =>
  digest({
    card: {
      id: card.id,
      heading: card.heading,
      hasPlayerCharacter: card.hasPlayerCharacter,
      state: card.state,
      logic: card.logic,
      over: card.over,
      catalogs: card.catalogs,
      media: card.media,
      views: card.views,
      names: card.names,
      lore: card.lore.map((e) => ({
        id: e.id,
        enabled: e.enabled,
        at: e.at,
        access: e.access,
        activation: e.activation,
        residency: e.residency,
        unlock: e.unlock,
        offer: e.offer,
      })),
      theaters: card.theaters?.map(timelineTheater),
    },
    layer: { names: resolved.names, theaters: resolved.theaters.map(timelineTheater) },
    packTitles: packTitles(rows, resolved.names),
  })
