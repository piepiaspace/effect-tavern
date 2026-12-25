import { CardId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The shelf: the install's cards, every one of them. One table (data.ts `card`) and one owner per row: the program ships
// no card and reads none from beside itself, so a card is here because a file, the workshop or a card library (depot.ts)
// put it here, and the row says which (`Origin`). Everything a card passes on its way in is behind `install`: the text
// read as YAML or JSON, the gate (runtime author.ts `validateCard`: schema, rules, initial world, lint; one error and
// nothing is written), the id's collision with a card already here, the facets beside the json, the origin stamped.
// A caller holding a card's text or value knows nothing else.
//
// `remove` drops a card together with its stories and its local row. `text` is the card as a file again, and `install(text(id))` is
// the same card. The workshop writes the shelf itself, with no copy of a card kept beside it: `create` is a blank card
// of a fresh id (every section empty passes the gate, and a story of it begins on an empty line), `whole` the card as
// it stands with its revision, `save` the card whole over the one of its id, through the same gate. A card is a card
// from its first save on. A save names the revision it was written from: the workshop holds a card while its author
// types, and a card that changed under it meanwhile (an install from a terminal, another window) is `card-changed`,
// never overwritten by a page that has not seen it.
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { decodeCard, type Card } from "@effect-tavern/runtime/src/card.ts"
import type { CardRow, Origin } from "@effect-tavern/runtime/src/library.ts"
import { prepareCard, type Facets, type PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import { parseCard, printCard } from "@effect-tavern/runtime/support/yaml.ts"
import type { Data } from "./data.ts"
import {
  BundleError,
  packCardZip,
  readBundleAssets,
  readCardManifest,
  type ReadSource,
} from "@effect-tavern/runtime/src/bundle.ts"
import { bundleAssetPaths } from "@effect-tavern/runtime/src/media.ts"
import { hashBytes, normalizedAsset, revisionHash, ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { leasedMediaCas, memoryMediaCas, sliceBytes, type LeasedMediaCas, type MediaCas } from "./media-cas.ts"
import type { PutMedia, MediaRow } from "./sqlite-media.ts"
import type { CardWritten } from "./sqlite-cards.ts"
import { openSteps } from "./sqlite-writes.ts"
import type { CardDraft } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { requireRow, type Step } from "./sqlite-batch.ts"
import type { ViewRows } from "./sqlite-view.ts"
import { preparedCache } from "./prepared-cache.ts"

/** What the shelf or a card library refuses, by a code a client draws in its own words and the status the wire answers
 *  with. `card-exists` is the one a caller answers by asking again with `replace`. */
import { Refused, type CardDiagnostic } from "./errors.ts"
export { Refused } from "./errors.ts"
const noCard = (id: string) => new Refused({ code: "no-card", message: `no card ${id}`, status: 404 })
const invalidCard = (diagnostics: readonly CardDiagnostic[]) =>
  new Refused({
    code: "card-invalid",
    message: diagnostics.map((d) => `${d.level} ${d.rule} ${d.path}: ${d.message}`).join("\n"),
    diagnostics,
  })

/** A card with nothing in it: what the workshop's New puts on the shelf, under the name the shelf is to call it. */
const blank = (id: string, title?: string): Card => ({
  id: CardId.make(id),
  ...(title && { title }),
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
})

/** Through the gate or not at all: the card, or `card-invalid` carrying every error diagnostic. */
const checkedCard = (value: unknown, preparePure?: (source: string) => PureInvoker): Card => {
  const { card, diagnostics } = validateCard(value, preparePure ? { preparePure } : undefined)
  const errors: CardDiagnostic[] = diagnostics
    .filter((d) => d.level === "error")
    .map(({ level, rule, path, message }) => ({ level, rule, path, message }))
  if (!card || errors.length) throw invalidCard(errors)
  return card
}
/** A bundle that cannot be read is the card's fault, by the gate's words; one too large is the wire's `too-large`. */
const bundleRefusal = (e: BundleError) =>
  e.reason === "too-large"
    ? new Refused({
        code: "too-large",
        message: e.message,
        status: 413,
        ...(e.limit !== undefined && { limit: e.limit }),
      })
    : invalidCard([{ level: "error", rule: `bundle-${e.reason}`, path: e.path ?? "$", message: e.message }])
const fromBundle = async <A>(f: () => Promise<A>): Promise<A> => {
  try {
    return await f()
  } catch (e) {
    throw e instanceof BundleError ? bundleRefusal(e) : e
  }
}
/** A card's text read as YAML or JSON, through the gate. */
const parsedCard = (input: unknown, preparePure?: (source: string) => PureInvoker): Card => {
  let value = input
  if (typeof input === "string")
    try {
      value = parseCard(input)
    } catch (e) {
      throw invalidCard([
        { level: "error", rule: "schema", path: "$", message: e instanceof Error ? e.message : String(e) },
      ])
    }
  return checkedCard(value, preparePure)
}
const cardRevision = (stored: unknown): string => revisionHash(normalizedAsset("card", stored))

export const shelf = (
  data: Data,
  {
    removing = () => {},
    updated = () => {},
    live = () => false,
    budget,
    preparePure,
    media: rawCas = memoryMediaCas(),
  }: {
    removing?: (id: string) => void
    updated?: (id: CardId, prepared: PreparedCard) => void
    live?: (id: CardId) => boolean // a card some open session is on (library.ts): its prepared form is never dropped
    budget?: number // the browse pool's bytes (prepared-cache.ts `PREPARED_BYTES`)
    preparePure?: (source: string) => PureInvoker
    /** Where a card's bundle files go (media-cas.ts); a test's memory when none. */
    media?: MediaCas | LeasedMediaCas
  } = {},
) => {
  const cas: LeasedMediaCas = "acquire" in rawCas ? rawCas : leasedMediaCas(rawCas)
  const pureOpt = preparePure ? { preparePure } : undefined
  const row = data.cards.row
  // Every card the shelf writes or reads lands here prepared (runtime assembly.ts `prepareCard`): the shelf is the only
  // writer of the card table, so what it holds is the card as stored.
  const cache = preparedCache({ live, ...(budget !== undefined && { budget }) })
  /** One card prepared; `no-card` when it is not here. Read from the table only when the shelf holds none. */
  const prepared = (id: CardId): PreparedCard => {
    const hit = cache.get(id)
    if (hit) return hit
    const saved = data.cards.snapshot(id)
    if (!saved) throw noCard(id)
    return stored(id, saved.json)
  }
  /** A card read from the table, prepared and kept, weighed by its json. */
  const stored = (id: CardId, json: string, parsed?: Record<string, unknown>): PreparedCard => {
    const p = prepareCard(decodeCard({ ...(parsed ?? JSON.parse(json)), id }), json.length, undefined, pureOpt)
    cache.set(id, p)
    return p
  }
  /** What a card's view stands on (sqlite-view.ts `viewRows`), in one read, with the card prepared: its json comes
   *  along only when the shelf holds no prepared form of it, and lands here as `prepared` would put it. No card on
   *  the shelf (the story's, or the one asked for): no `prepared`, and the caller says what is missing. */
  const view = (ask: { storyId?: StoryId; cardId?: CardId }): { rows: ViewRows; prepared?: PreparedCard } => {
    const rows = data.viewRows({ ...ask, held: cache.ids() })
    if (!rows.card) return { rows }
    const { id, json } = rows.card
    return { rows, prepared: cache.get(id) ?? (json === undefined ? prepared(id) : stored(id, json)) }
  }
  const get = (id: CardId): Card => prepared(id).card
  const rev = (id: string): string => cardRevision({ ...(data.cards.get(id) as object), id })
  /** A card through the gate, prepared once: its facets go beside the json, and the prepared form is kept, weighed by
   *  the json the write stored. The shelf row as written; none when the write lost to a concurrent one. */
  const write = (card: Card, store: (facets: Facets) => CardWritten | undefined): CardRow | undefined => {
    const p = prepareCard(card, 0, cache.get(card.id), pureOpt)
    const written = store(p.meta.facets)
    if (written === undefined) return undefined
    const next = { ...p, bytes: written.bytes }
    cache.set(card.id, next)
    updated(card.id, next)
    return written.row
  }
  const put = (
    card: Card,
    origin: Origin,
    anchor = true,
    preJson?: string,
    media?: PutMedia,
    guard?: Step[],
  ): CardRow => write(card, (f) => data.cards.put(card, f, origin, anchor, preJson, media, guard))!
  /** What an install may write over: an id already here only when the caller says so. */
  const admit = (card: Card, replace: boolean) => {
    if (!replace && row(card.id))
      throw new Refused({ code: "card-exists", message: `card ${card.id} is already installed`, status: 409 })
  }
  /** A card's bundle files, checked through the single runtime bundle gate and put in the pool while holding in-flight
   *  leases so concurrent GC cannot unlink a blob before Phase 2 commits its SQLite pointer. */
  const collect = async (card: Card, source: ReadSource, leased: ObjectId[]): Promise<MediaRow[]> => {
    const out: MediaRow[] = []
    const { diagnostics } = await readBundleAssets(source, card, {
      onAsset: async ({ path, bytes, ext, mime }) => {
        const hash = hashBytes(bytes)
        await cas.acquire(hash)
        leased.push(hash)
        await cas.put(hash, bytes)
        out.push({ path, hash, ext, mime, bytes: bytes.byteLength })
      },
    })
    const errors: CardDiagnostic[] = diagnostics
      .filter((d) => d.level === "error")
      .map(({ level, rule, path, message }) => ({ level, rule, path, message }))
    if (errors.length) throw invalidCard(errors)
    return out
  }
  const putWithList = (
    card: Card,
    origin: Origin,
    anchor = true,
    gc = true,
    preJson?: string,
    media?: PutMedia,
    guard?: Step[],
  ): { card: CardRow; cards: CardRow[] } => {
    let cards!: CardRow[]
    const cardRow = write(card, (f) => {
      const res = data.cards.putWithList(card, f, origin, anchor, gc, preJson, media, guard)
      cards = res.cards
      return res.written
    })!
    return { card: cardRow, cards }
  }
  const runInstallFrom = async <R>(
    source: ReadSource,
    replace: boolean,
    finish: (card: Card, media: MediaRow[]) => R,
  ): Promise<R> => {
    const { text } = await fromBundle(() => readCardManifest(source))
    const card = parsedCard(text, preparePure)
    admit(card, replace)
    const leased: ObjectId[] = []
    try {
      const media = await fromBundle(() => collect(card, source, leased))
      admit(card, replace)
      return finish(card, media)
    } finally {
      if (leased.length) cas.release(leased)
    }
  }
  const beginRemove = (id: CardId) => {
    if (!row(id)) throw noCard(id)
    // out of the pool first: the sessions closing on it trim the pool, which must not weigh a card about to go
    cache.delete(id)
    removing(id)
  }
  const makeBlank = (title?: string): Card => {
    let id: string
    do id = `card-${crypto.randomUUID().slice(0, 8)}`
    while (row(id))
    return checkedCard(blank(id, title?.trim()))
  }
  const checkFiles = (card: Card, mediaPaths: readonly string[]) => {
    // the workshop edits words, not files: a save may name only files the card already has (from the same snapshot read)
    const files = bundleAssetPaths(card.catalogs)
    if (files.length) {
      const have = new Set(mediaPaths)
      const missing = files.filter((f) => !have.has(f))
      if (missing.length)
        throw invalidCard(
          missing.map((f) => ({
            level: "error" as const,
            rule: "bundle-missing-asset",
            path: "catalogs",
            message: `${f} is not among the card's files: install the card again from its folder or a .zip to add it`,
          })),
        )
    }
  }
  const saveCard = (id: CardId, value: unknown, was?: string, withList = false) => {
    const saved = data.cards.snapshot(id)
    if (!saved) throw noCard(id)
    const origin: Origin = saved.origin ? JSON.parse(saved.origin) : { via: "file" }
    let raw: Record<string, unknown> | undefined
    const getRaw = () => (raw ??= JSON.parse(saved.json) as Record<string, unknown>)
    let currentRev: string | undefined
    const getCurrentRev = () => (currentRev ??= cardRevision({ ...getRaw(), id }))
    if (was !== undefined && was !== getCurrentRev())
      throw new Refused({ code: "card-changed", message: `card ${id} has changed since it was read`, status: 409 })
    const card = checkedCard(value, preparePure)
    if (card.id !== id)
      throw invalidCard([{ level: "error", rule: "schema", path: "id", message: `the card is ${card.id}, not ${id}` }])
    checkFiles(card, saved.mediaPaths)
    const { id: _id, ...body } = card
    const nextJson = JSON.stringify(body)
    const prev = cache.get(id) ?? stored(id, saved.json, raw)
    const unchanged =
      nextJson === saved.json ||
      (() => {
        const { id: _prevId, ...prevBody } = prev.card
        return nextJson === JSON.stringify(prevBody)
      })()
    if (unchanged) {
      const had: CardRow = {
        id,
        title: prev.card.title ?? id,
        ...(prev.card.summary ? { summary: prev.card.summary } : {}),
        facets: prev.meta.facets,
        origin,
      }
      return { card: had, rev: getCurrentRev(), cards: withList ? data.cards.list() : [] }
    }
    const nextOrigin = origin.via === "workshop" ? origin : { ...origin, edited: true }
    const guard = [
      requireRow(
        "card-changed",
        "select 1 from card where id=? and json=? and origin is ?",
        id,
        saved.json,
        saved.origin,
      ),
    ]
    const nextRev = cardRevision(card)
    if (withList) {
      const res = putWithList(card, nextOrigin, false, false, nextJson, undefined, guard)
      return { card: res.card, rev: nextRev, cards: res.cards }
    }
    return { card: put(card, nextOrigin, false, nextJson, undefined, guard), rev: nextRev, cards: [] }
  }
  return {
    /** The card of `id` changed by `change`, through the gate, retried over a concurrent write; the row as it now
     *  stands, also when `change` gives the card back untouched and nothing is written. */
    edit: (id: CardId, change: (card: Card) => unknown): CardRow => {
      for (;;) {
        const saved = data.cards.snapshot(id)
        if (!saved) throw noCard(id)
        const origin: Origin = saved.origin ? JSON.parse(saved.origin) : { via: "file" }
        const card = decodeCard({ ...JSON.parse(saved.json), id })
        const next = change(card)
        if (next === card) return row(id)!
        const checked = checkedCard(next, preparePure)
        const written = write(checked, (f) => data.cards.replace(id, saved, checked, f, { ...origin, edited: true }))
        if (written) return written
      }
    },
    /** A card written whole over its row in the batch of a catalog write (#352 M3, library-ports.ts): `steps` first (the
     *  check that the row still holds what was read, the receipt), through the gate, its prepared form kept. A card that
     *  arrived from elsewhere is marked `edited`, as a workshop save marks it. */
    catalogWrite: (value: unknown, steps: Step[]): CardRow => {
      const card = checkedCard(value, preparePure)
      const saved = data.cards.snapshot(card.id)
      if (!saved) throw noCard(card.id)
      checkFiles(card, saved.mediaPaths)
      const origin: Origin = saved.origin ? JSON.parse(saved.origin) : { via: "file" }
      const next = origin.via === "workshop" ? origin : { ...origin, edited: true }
      return write(card, (f) => data.cards.replaceIn(card, f, next, steps))!
    },
    /** Every card of the install as a row, by title. */
    list: (): CardRow[] => data.cards.list(),
    /** The shelf as the catalog lists it: each card's size and the parts of a world it declares beside its title. */
    index: () => data.cards.index(),
    /** One card whole; `no-card` when it is not here. */
    get,
    prepared,
    view,
    /** Drops what the browse pool holds beyond its budget: after a session closes, its card may no longer be live. */
    trim: cache.trim,
    /** The bytes of the prepared cards no live session holds (prepared-cache.ts). */
    inactiveBytes: cache.inactiveBytes,
    revision: rev,

    /** A revert: the anchor's card, and its files with it. */
    restore: (value: unknown, origin: Origin, guard: Step[], anchor?: string) =>
      put(checkedCard(value, preparePure), origin, false, undefined, anchor ? { anchor } : "checkpoint", guard),
    has: (id: string) => row(id) !== undefined,
    /** A card's text (YAML or JSON) or its value, onto the shelf as `origin` says it came. An id already here is
     *  `card-exists` unless `replace`: two authors may pick one id, and only the caller knows this is the same card again. */
    install: (
      input: unknown,
      origin: Origin,
      { replace = false, draft, at = Date.now() }: { replace?: boolean; draft?: CardDraft; at?: number } = {},
    ): CardRow => {
      const card = parsedCard(input, preparePure)
      admit(card, replace)
      const files = bundleAssetPaths(card.catalogs)
      if (files.length)
        throw invalidCard(
          files.map((f) => ({
            level: "error" as const,
            rule: "bundle-no-assets",
            path: "catalogs",
            message: `the card names its own file ${f}: install it from its folder or a .zip`,
          })),
        )
      return put(
        card,
        origin,
        true,
        undefined,
        [],
        draft
          ? [
              requireRow("card-exists", "select 1 where not exists(select 1 from card where id=?)", card.id),
              ...openSteps(draft, card.id, at),
            ]
          : [],
      )
    },
    /** A card from a source that may carry files (runtime bundle.ts: a folder, a .zip, a text): its text through the
     *  gate, then every bundle file it names checked and stored under in-flight leases, then the card and its files
     *  written in one transaction. Bytes first, pointers after: a failure in between leaves bytes no card points at,
     *  never the reverse. */
    installFrom: (source: ReadSource, origin: Origin, { replace = false } = {}): Promise<CardRow> =>
      runInstallFrom(source, replace, (card, media) => put(card, origin, true, undefined, media)),
    /** Same as `installFrom`, returning the updated shelf list in the same write batch (one bridge crossing). */
    installFromWithList: (
      source: ReadSource,
      origin: Origin,
      { replace = false } = {},
    ): Promise<{ card: CardRow; cards: CardRow[] }> =>
      runInstallFrom(source, replace, (card, media) => putWithList(card, origin, true, true, undefined, media)),
    /** The card to hand back as a file: its text, and with it every file of its own it names, packed with that text
     *  as `card.yaml` (runtime bundle.ts `packCardZip`): what `installFrom` reads back to the same card. */
    exportFile: async (id: CardId): Promise<{ card: Card; text: string; zip?: Uint8Array }> => {
      const card = get(id)
      const text = printCard(card)
      const paths = bundleAssetPaths(card.catalogs)
      if (!paths.length) return { card, text }
      const stored = new Map(data.media.of(id).map((m) => [m.path, m.hash]))
      const assets: [string, Uint8Array][] = Array.from({ length: paths.length })
      let next = 0
      const worker = async () => {
        for (let i = next++; i < paths.length; i = next++) {
          const path = paths[i]
          const hash = stored.get(path)
          const slice = hash === undefined ? undefined : await cas.read(ObjectId.make(hash))
          if (!slice)
            throw new Refused({ code: "media-missing", message: `the file ${path} of card ${id} is gone`, status: 500 })
          assets[i] = [path, await sliceBytes(slice)]
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, paths.length) }, worker))
      return { card, text, zip: packCardZip({ cardText: text, assets }) }
    },
    /** The card's bundle files as stored: path, object, extension (sqlite-media.ts). */
    media: (id: CardId) => data.media.of(id),
    /** The pool the files are in. */
    pool: cas,
    /** Gone, with its stories and the player's local row on it. */
    remove: (id: CardId) => {
      beginRemove(id)
      data.cards.del(id)
    },
    /** Same as `remove`, returning the updated shelf list in the same batch. */
    removeWithList: (id: CardId): CardRow[] => {
      beginRemove(id)
      return data.cards.delWithList(id)
    },
    /** The card and its file text from a single read. */
    file: (id: CardId): { card: Card; text: string } => {
      const card = get(id)
      return { card, text: printCard(card) }
    },
    /** The card as a card file's text: what `install` reads back to the same card. */
    text: (id: CardId): string => printCard(get(id)),
    /** A blank card of a fresh id, the workshop's: on the shelf at once, playable as it stands. `title` is what the
     *  shelf calls it until its author names it (the client's word for a card without a name); none, its id. */
    create: (title?: string): CardRow => put(makeBlank(title), { via: "workshop" }),
    /** Same as `create`, returning the updated shelf list in the same batch (no redundant existence check). */
    createWithList: (title?: string): { card: CardRow; cards: CardRow[] } =>
      putWithList(makeBlank(title), { via: "workshop" }, true, false),
    /** The card whole with its revision: what the workshop reads, and names again when it saves. */
    whole: (id: CardId): { card: Card; rev: string } => {
      const saved = data.cards.snapshot(id)
      if (!saved) throw noCard(id)
      const p = cache.get(id) ?? stored(id, saved.json)
      return { card: p.card, rev: cardRevision({ ...JSON.parse(saved.json), id }) }
    },
    /** The workshop's save: the card whole, through the gate, over the card of this id. A card that arrived from
     *  elsewhere keeps where it came from and is marked `edited`; one that began here is the workshop's. A save that
     *  changes nothing writes nothing: the origin stands and no open session is moved. With `was`, the revision the
     *  caller read, a card that has changed since is `card-changed` and stands. */
    save: (id: CardId, value: unknown, was?: string): CardRow => saveCard(id, value, was, false).card,
    /** Same as `save`, returning `{ card, cards, rev }` in two DB calls (one read, one write+list batch). */
    saveWhole: (id: CardId, value: unknown, was?: string): { card: CardRow; cards: CardRow[]; rev: string } =>
      saveCard(id, value, was, true),
  }
}
export type Shelf = ReturnType<typeof shelf>
