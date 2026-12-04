import {
  CardId,
  HatId,
  ModelId,
  NodeId,
  PackId,
  PersonaId,
  ProviderId,
  SecretId,
  ResourceId,
  StoryId,
  StoredPersonaId,
} from "@effect-tavern/runtime/src/ids.ts"
import { readInput } from "./request-input.ts"
import { mask, modelError, ModelError } from "@effect-tavern/provider"
import { diagnose, publicFailure } from "./failure.ts"
import { InvalidRequest, NoStory } from "./errors.ts"
// The library behind the wire: every card's stories and the player's personas. A story is a session over its rows in
// data.ts on the card its row names (`story.card`, read off the shelf on every request), with the player's
// rows the library stores (runtime layer.ts; the install's default pack under the card), and the turn in flight beside it (turn.ts): a
// turn is the story's, it runs to its end whoever listens, one at a time per story and with no lock across stories.
// Each story snapshots its card's choice at creation. A following story uses the card persona or its snapshotted
// library default. A picked story uses that library persona, and an explicit null pick disables both.
// Deleting a persona drops it from every story, every card pick and the default mark (no silent fallback). The
// library holds no "open story": each request names its own (serve.ts reads `x-tavern-story`) and `session(id)` opens
// that story's session on first use and keeps it, so two clients on two stories never move each other. What every story shares is
// the install's: the player's rows, personas, hats, providers and routing. A hat is the player's too, worn where the
// routing puts it (`Routing.hat`, `stageHats`) and read from the table on every request the same way: an edit is in
// force from the next request, and deleting a hat takes it off the routing (`pruneHat`). The player's rows the same way:
// read on every request (`rowsOf`), so a session holds none of them; deleting a pack takes it off every card it hung on.
// The model each stage runs on is the routing row's (provider, model) pair, the stage's own or the default, resolved
// from the tables on every call the same way: a routing or provider edit is in force from the next request. A pair
// that does not resolve (provider gone, disabled, no key, no endpoint) fails that request naming the provider. A stage
// the row does not name runs on `model`, the environment's (dev.ts); `pinned` puts it over the row (MODEL=fake).
// Every turn's stream passes through the `logbook` (logbook.ts), which only reads it: the story's store files the
// turn's calls with the nodes they belong to (sqlite.ts `store`). A library given none has a silent one (nothing is
// printed before a host says it is up).
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import {
  FREE_CHAT_ID,
  storyPersona,
  uniqueAssetName,
  type CardRow,
  type CardView,
  type Persona,
  type StoryRow,
} from "@effect-tavern/runtime/src/library.ts"
export type { CardRow } from "@effect-tavern/runtime/src/library.ts"
export { Routing } from "@effect-tavern/runtime/src/session.ts"
import {
  bind,
  capabilities,
  compileNativeDecision,
  compileLlmDecision,
  connection,
  ConnectionError,
  decisionUrl,
  probeDecision,
  type CompileOptions,
  type DecisionConfig,
  type BoundDecision,
  listModels,
  plan,
  text,
  secretType,
  secretView,
  type Connection,
  type Format,
  type ListedModel,
  type Model,
  type ModelEntry,
  type Probe,
  type Provider,
  type Secret,
  type Trace,
} from "@effect-tavern/provider"
import { author } from "./author.ts"
import { transferPack } from "./pack-transfer.ts"
import { hasCardPersona, personaLabel, type Card } from "@effect-tavern/runtime/src/card.ts"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import { Hat, hatToolProblem, normalizeHatDelivery } from "@effect-tavern/runtime/src/fragment.ts"
import {
  decodeLayer,
  decodeStoredLayer,
  Local as LocalSchema,
  type Layer,
  type Local,
  type Rows,
} from "@effect-tavern/runtime/src/layer.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import type { StoryPatchPayload } from "@effect-tavern/runtime/src/api.ts"
import { prepareCard, preparedOf, type PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import { policyFor } from "@effect-tavern/runtime/src/history.ts"
import {
  previewNarrate,
  type PreviewConnectionMeta,
  type PreviewNarrateResult,
} from "@effect-tavern/runtime/src/preview.ts"
import {
  Routing,
  cardView,
  makeSession,
  type Phase,
  type Pair,
  type Session,
  type Change,
  type Turn as Logged,
} from "@effect-tavern/runtime/src/session.ts"
import { Effect, Schema, Stream } from "effect"
import type { Code } from "./term/index.ts"
import type { Failure, TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import type { Data } from "./data.ts"
import type { ViewRows } from "./sqlite-view.ts"
import { depots } from "./depot.ts"
import { openLogbook, type Logbook } from "./logbook.ts"
import type { Exported } from "./export.ts"
import { names } from "./names.ts"
import { outbound } from "./proxy-host.ts"
import { readHttps } from "./remote.ts"
import { Refused, shelf } from "./shelf.ts"
import {
  checkpointObject,
  decodeStoredHat,
  checkpointValue,
  checkpointPersona,
  CheckpointRefused,
  decideCheckpoint,
} from "./checkpoint.ts"
import { deriveStanding, type CheckpointKind, type CheckpointMutation } from "@effect-tavern/runtime/src/storage.ts"
import type { Origin } from "@effect-tavern/runtime/src/library.ts"
import { Busy, makeTurn, type Out, type Turn } from "./turn.ts"
import { SESSIONS, sessionCache } from "./session-cache.ts"

type StoryPatch = typeof StoryPatchPayload.Type
export type PublicError = Failure & { kind: "error"; code: Code; phase: Phase }
export type PublicEvent = TimelineEvent | PublicError

/** No pair for the stage and no environment model. Its `code` rides the stream's `error` event (serve.ts), so the client
 *  offers its way into Settings → 默认模型 without reading the message; a pair with no connection (providers.ts
 *  `ConnectionError`) rides it the same way, into Settings → 服务商, and every other failure by its fault code. */
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
export { NoModel } from "@effect-tavern/provider/src/providers.ts"

import { PreviewError } from "./errors.ts"
export { PreviewError } from "./errors.ts"

const FREE_CHAT_PREPARED = prepareCard(
  {
    id: CardId.make(FREE_CHAT_ID),
    title: "自由对话",
    fiction: [],
    greetings: [],
    rules: { fields: [], actions: [] },
    lore: [],
    guard: [],
  },
  0,
)

const PreviewInputSchema = Schema.Struct({
  text: Schema.String,
  note: Schema.optional(Schema.String),
  invoke: Schema.optional(Schema.Array(ResourceId)),
})

const PreviewHead = {
  hatId: Schema.optional(Schema.NullOr(HatId)),
  candidateHat: Schema.optional(Schema.Unknown),
  input: Schema.optional(PreviewInputSchema),
}
const PreviewAssumed = {
  assumedReads: Schema.optional(Schema.Array(Schema.String)),
  assumedMust: Schema.optional(Schema.Array(Schema.String)),
  assumedMay: Schema.optional(Schema.Array(Schema.String)),
  assumedTone: Schema.optional(Schema.String),
}
/** The facet a preview cuts: the hat alone; a card at an opening (`cardId` or `candidateCard`); a story's node (`nodeId`
 *  absent: the story's head; null: before its first turn). */
export const PreviewRequest = Schema.Union([
  Schema.Struct({ ...PreviewHead, facet: Schema.Literal("hat") }),
  Schema.Struct({
    ...PreviewHead,
    ...PreviewAssumed,
    facet: Schema.Literal("card"),
    cardId: Schema.optional(CardId),
    candidateCard: Schema.optional(Schema.Unknown),
    greetingIndex: Schema.optional(Schema.NullOr(Schema.Int)),
    fields: Schema.optional(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))),
    events: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    ...PreviewHead,
    ...PreviewAssumed,
    facet: Schema.Literal("story"),
    storyId: StoryId,
    nodeId: Schema.optional(Schema.NullOr(NodeId)),
  }),
])
export type PreviewRequest = typeof PreviewRequest.Type
type Assumed = Pick<Extract<PreviewRequest, { facet: "card" }>, keyof typeof PreviewAssumed>
const decodePreviewRequest = Schema.decodeUnknownSync(PreviewRequest)
const decodeHat = Schema.decodeUnknownSync(Hat)

export const library = ({
  data,
  model: env,
  pinned = false,
  fetch: cardFetch,
  logbook = openLogbook(),
  sessionCap = SESSIONS,
  preparedBytes,
}: {
  data: Data
  model?: (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model
  pinned?: boolean
  fetch?: Fetch // what a card library is read over (depot.ts); a test's own
  logbook?: Logbook
  sessionCap?: number // idle sessions kept (session-cache.ts); a test's own
  preparedBytes?: number // the shelf's browse pool (prepared-cache.ts); a test's own
}) => {
  const network =
    (c: { proxy?: string | false }): Fetch =>
    (input, init) =>
      outbound(input, init, c.proxy ?? data.network.read() ?? undefined)
  const fetch = cardFetch ?? network({})
  // The open stories (session-cache.ts): a session reads its card and rows on every request, so a card edit or a pack
  // toggle reaches it with no reopening, and a turn in flight keeps the assembly it began on (runtime session.ts). Idle
  // ones are bounded; a story with a turn in flight or an unheard failure is pinned.
  const sessions = sessionCache<StoryId, { session: Session; turn: Turn; card: CardId }>({
    capacity: sessionCap,
    pinned: (s) => s.turn.busy !== null || s.turn.pendingFailure,
    dropped: () => cards.trim(),
  })
  // The install's cards (shelf.ts), each prepared once per version and kept while a session is on it. A card removed
  // takes the open sessions on it along: a turn in flight is aborted before its stories are deleted.
  const cards = shelf(data, {
    removing: (card) => {
      for (const [id, cached] of sessions.entries()) {
        if (cached.card !== card) continue
        cached.turn.abort()
        sessions.delete(id)
      }
    },
    live: (card) => [...sessions.values()].some((s) => s.card === card),
    ...(preparedBytes !== undefined && { budget: preparedBytes }),
  })
  const routing = (): Routing => (data.routing.read() as Routing | undefined) ?? {}
  const providerOf = (id: string): Provider => {
    const p = data.providers.list().find((x) => x.id === id)
    if (!p) throw new ConnectionError({ code: "provider-missing", message: `no provider ${id}` })
    return p
  }
  const secretOf = (p: Provider) => data.secrets.list().find((s) => s.id === p.secret)
  const decision = (): DecisionConfig | undefined => data.decision.read() as DecisionConfig | undefined
  /** The hat id a routed phase wears: narrate + review stages (check, polish, record) only; an explicit null opts out
   *  of the main hat, undefined inherits it, and non-hat stages stay bare. */
  const hatFor = (r: Routing, phase: Phase | "author"): string | undefined => {
    if (phase !== "narrate" && phase !== "check" && phase !== "polish" && phase !== "record") return undefined
    const stageHat = r.stages ? r.stageHats?.[phase] : undefined
    return stageHat === null ? undefined : (stageHat ?? r.hat)
  }
  const routedEntry = (pair: Pair) => {
    const p = providerOf(pair.provider)
    const m = p.models.find((x) => x.id === pair.model)
    if (!m)
      throw new ConnectionError({ code: "provider-no-model", message: `provider "${p.name}": no model ${pair.model}` })
    return { p, m }
  }
  const connectDecision = (config: DecisionConfig, options: CompileOptions = {}) => {
    if (config.mode === "native") {
      const key = data.secrets.list().find((s) => s.id === config.secret)
      return {
        model: compileNativeDecision(config, key, { fetch: network(config), ...options }),
        url: decisionUrl(config),
      }
    }
    const { p, m } = routedEntry(config.target)
    const c = connection(p, m, secretOf(p))
    return {
      model: compileLlmDecision(bind(c, { fetch: network(c), ...options })),
      url: plan(c.format, c.endpoint, c.model).generate,
    }
  }
  /** A pair as the session runs it: the flattened connection, bound, wearing the routing's hat. */
  const resolve = (pair: Pair, hatId: string | undefined, onExchange?: CompileOptions["onExchange"]): Model => {
    const { p, m } = routedEntry(pair)
    const conn = connection(p, m, secretOf(p))
    return bind(hatId !== undefined ? { ...conn, hat: hatId } : conn, { onExchange, fetch: network(conn) })
  }
  const model = (phase: Phase | "author", onExchange?: CompileOptions["onExchange"]): Model => {
    const r = pinned ? {} : routing()
    const pair = r.stages?.[phase] ?? r.default
    if (pair) return resolve(pair, hatFor(r, phase), onExchange)
    if (!env) throw new NoModel()
    return env(phase === "author" ? "record" : phase, onExchange)
  }
  /** The fold policy off the narrate pair's model entry (the one stage that reads the unfolded tail), never throwing:
   *  `GET /nodes` folds before any model is needed, on a fresh install too. No pair, no entry, or pinned → 1M default. */
  const policy = () => {
    const r = pinned ? {} : routing()
    const pair = r.stages?.narrate ?? r.default
    const m =
      pair &&
      data.providers
        .list()
        .find((x) => x.id === pair.provider)
        ?.models.find((x) => x.id === pair.model)
    return policyFor(m?.contextTokens, r.foldThreshold)
  }
  /** The routing row without the pairs `keep` refuses; written only when something went. */
  const prune = (keep: (pair: Pair) => boolean) => {
    const r = routing()
    const stages = Object.entries(r.stages ?? {}).filter(([, v]) => v && keep(v))
    const lost = (r.default && !keep(r.default)) || stages.length !== Object.keys(r.stages ?? {}).length
    if (!lost) return
    data.routing.write({
      ...(r.default && keep(r.default) && { default: r.default }),
      ...(r.hat !== undefined && { hat: r.hat }),
      ...(r.foldThreshold !== undefined && { foldThreshold: r.foldThreshold }),
      ...(r.stages && { stages: Object.fromEntries(stages) }),
      ...(r.stageHats && { stageHats: r.stageHats }),
    })
  }
  /** Clear a deleted hat id from the routing row; written only when it was referenced. */
  const pruneHat = (id: string) => {
    const r = routing()
    const stageHats = Object.entries(r.stageHats ?? {}).filter(([, v]) => v !== id)
    const lost = r.hat === id || stageHats.length !== Object.keys(r.stageHats ?? {}).length
    if (!lost) return
    data.routing.write({
      ...(r.default && { default: r.default }),
      ...(r.hat !== undefined && r.hat !== id && { hat: r.hat }),
      ...(r.stages && { stages: r.stages }),
      ...(stageHats.length > 0 && { stageHats: Object.fromEntries(stageHats) }),
    })
  }
  /** A provider probed whether or not it is enabled (the player tests before switching it on), on a model entry of its
   *  own or a bare id, with the one fetch traced. */
  const probe = (id: string, m: ModelEntry) => {
    const p = providerOf(id)
    return connection({ ...p, enabled: true }, m, secretOf(p))
  }
  /** One request through `c` as a Probe: the fetch's trace (the last one, when ai-sdk retried; status 0 when nothing
   *  answered), or `url` with status 0 when it never got to a fetch. `code` is the first socket error code down the
   *  cause chain (ai-sdk wraps the fetch error, call.ts wraps that). */
  const probed = async (
    formats: Format[],
    url: string,
    go: (onTrace: (t: Trace) => void) => Promise<unknown>,
  ): Promise<Probe> => {
    let trace: Trace | undefined
    const onTrace = (t: Trace) => void (trace = t)
    let error: string | undefined
    let code: string | undefined
    try {
      await go(onTrace)
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      for (let x: unknown = e, i = 0; x instanceof Error && i < 6; x = x.cause, i++) {
        const c = (x as { code?: unknown }).code
        if (typeof c === "string" && c) {
          code = c
          break
        }
      }
    }
    const { url: sent, method, status, ms } = trace ?? { url, method: "GET", status: 0, ms: 0 }
    return {
      formats,
      url: sent,
      method,
      status,
      ms,
      ok: error === undefined,
      ...(code && { code }),
      ...(error !== undefined && { error }),
    }
  }
  /** The format a listed model goes under, when the listing says it is not on the provider's default protocol and an
   *  endpoint the provider has is on one it names; otherwise none (the default, or nothing known). */
  const formatFor = (p: Provider, formats: Format[] | undefined): Format | undefined =>
    formats && !formats.includes(p.defaultFormat) ? formats.find((f) => p.endpoints[f]?.url.trim()) : undefined
  /** Where a provider lists models: one group per distinct listing URL over every endpoint it has (two formats on
   *  one address are one group, under the default format's auth), the default's first. What the listing and the
   *  connectivity probe both walk, so they never disagree on which endpoints exist. Throws on a bad configuration. */
  const listings = (id: string): Array<{ url: string; formats: Format[]; c: Connection }> => {
    const p = providerOf(id)
    const formats = (Object.keys(p.endpoints) as Format[]).filter((f) => p.endpoints[f]?.url.trim())
    const ordered = [p.defaultFormat, ...formats.filter((f) => f !== p.defaultFormat)]
    const byUrl = new Map<string, { url: string; formats: Format[]; c: Connection }>()
    for (const f of ordered) {
      const c = probe(id, { id: ModelId.make(""), format: f })
      const url = plan(c.format, c.endpoint).models
      const g = byUrl.get(url) ?? { url, formats: [], c }
      g.formats.push(f)
      byUrl.set(url, g)
    }
    return [...byUrl.values()]
  }
  /** What the pick rules below read: the player's row on a card, the install's defaults, and the packs and personas
   *  by id. From the tables one read at a time (`tablePicks`), or from one view read's candidates (`fetchedPicks`,
   *  sqlite-view.ts): the same rules either way. */
  interface Picks {
    local: () => Local | undefined
    defaultPack: () => PackId | null
    defaultPersona: () => PersonaId | null
    pack: (id: string) => Layer | undefined
    persona: (id: string) => Persona | undefined
  }
  const tablePicks = (card: CardId): Picks => ({
    local: () => data.locals.get(card),
    defaultPack: () => data.packs.default(),
    defaultPersona: () => data.personas.fallback(),
    pack: (id) => data.packs.get(id),
    persona: (id) => data.personas.list().find((p) => p.id === id),
  })
  const fetchedPicks = (r: ViewRows): Picks => ({
    local: () => r.local,
    defaultPack: () => r.defaults.pack,
    defaultPersona: () => r.defaults.persona,
    pack: (id) => r.packs.find((p) => p.id === id),
    persona: (id) => r.personas.find((p) => p.id === id),
  })
  const personaOf = (
    id: string | null | undefined,
    yields = false,
    find: Picks["persona"] = (id) => data.personas.list().find((p) => p.id === id),
  ) => storyPersona(id, yields, find)
  /** New stories copy the card's explicit pick, or snapshot the default persona. */
  const personaFor = (
    card: Card,
    pick: PersonaId | null | undefined,
    fallback: Picks["defaultPersona"] = () => data.personas.fallback(),
  ): { id: PersonaId | null; yields: boolean } =>
    pick !== undefined
      ? { id: pick, yields: false }
      : { id: hasCardPersona(card) || card.hasPlayerCharacter === false ? null : fallback(), yields: true }
  const listHats = (): Hat[] => data.hats.list().map(normalizeHatDelivery)
  const hat = (id: string) => listHats().find((h) => h.id === id)
  /** The player's rows on a card, as `resolve` takes them: read on every request, a session keeps none. */
  const rowsOf = (
    card: CardId,
    persona: Rows["persona"],
    picked?: PackId | null,
    picks: Picks = tablePicks(card),
  ): Rows => {
    const local = picks.local()
    const id = picked === undefined ? (local?.pack === undefined ? picks.defaultPack() : local.pack) : picked
    return { pack: id === null ? undefined : picks.pack(id), local, persona }
  }
  const localOf = (card: CardId): Local => data.locals.get(card) ?? { id: "local", name: card, card }
  const checkedHat = (value: unknown, decode = decodeHat) => {
    const h = normalizeHatDelivery(readInput(decode, value))
    const problem = hatToolProblem(h)
    if (problem) throw new InvalidRequest({ message: `hat "${h.name}": ${problem}` })
    return h
  }
  const readCheckpoint = (kind: CheckpointKind, id: string) => {
    const saved = data.checkpoints.read(kind, id)
    if (!saved) {
      if (kind === "card")
        throw new Refused({ code: "no-card", message: `no editable ${kind} for card ${id}`, status: 404 })
      throw new CheckpointRefused({ detail: { code: "no-checkpoint" } })
    }
    const object = checkpointObject(checkpointValue(kind, saved.value))
    const rev = kind === "card" ? cards.revision(id) : undefined
    const state = { working: { hash: object.hash, originEdited: !!saved.origin?.edited }, anchor: saved.anchor, rev }
    const status = { standing: deriveStanding(object.hash, saved.anchor), ...(rev !== undefined && { rev }) }
    return { object, state, status, origin: saved.origin }
  }
  const revert = (kind: CheckpointKind, id: string, value: unknown, origin: Origin | undefined, edited: boolean) => {
    switch (kind) {
      case "card": {
        const { edited: _edited, ...source } = origin ?? { via: "file" as const }
        cards.restore(value, { ...source, ...(edited && { edited: true }) })
        break
      }
      case "hat": {
        const h = checkedHat(value, decodeStoredHat)
        const name = h.name.trim()
        const taken = name && data.hats.list().find((other) => other.id !== id && other.name.trim() === name)
        if (taken)
          throw new CheckpointRefused({
            detail: {
              code: "checkpoint-conflict",
              conflict: { reason: "hat-name-taken", name: h.name, takenByHatId: taken.id },
            },
          })
        data.hats.put(h)
        break
      }
      case "pack":
        data.packs.put(readInput(decodeStoredLayer, value))
        break
      case "persona":
        data.personas.put(checkpointPersona(value))
        break
    }
  }
  /** A persona id not of the current form (one an older library stored) names a persona only when that row is here. */
  const storedOnly = (id: PersonaId | null | undefined): id is PersonaId =>
    typeof id === "string" && !Schema.is(PersonaId)(id)
  const checkPersonaReference = (id: PersonaId | null | undefined) => {
    if (storedOnly(id) && !data.personas.list().some((p) => p.id === id))
      throw new InvalidRequest({ message: "Invalid persona ID" })
  }
  const decodeShelf = Schema.decodeUnknownSync(
    Schema.Struct({ tags: LocalSchema.fields.tags, persona: Schema.optionalKey(Schema.NullOr(StoredPersonaId)) }),
  )
  type Toggle = { kind: "entries" | "fiction" | "products" | "lexicon"; id: string; enabled: boolean }
  /** One item of a card or a pack on or off, through the card gate for a card; the owner as it now stands, also when
   *  the item already was as asked. */
  function toggle(kind: "card", id: string, change: Toggle): { ok: true; card: CardRow }
  function toggle(kind: "pack", id: string, change: Toggle): { ok: true; pack: Layer }
  function toggle(
    kind: "card" | "pack",
    id: string,
    change: Toggle,
  ): { ok: true; card: CardRow } | { ok: true; pack: Layer }
  function toggle(
    kind: "card" | "pack",
    id: string,
    change: Toggle,
  ): { ok: true; card: CardRow } | { ok: true; pack: Layer } {
    const key = kind === "card" && change.kind === "entries" ? "lore" : change.kind
    const update = <O extends Card | Layer>(owner: O) => {
      const source: Partial<
        Record<typeof key, readonly { id: string; role?: string; tag?: string; on?: boolean; enabled?: boolean }[]>
      > = owner
      const items = source[key]
      const target = items?.find((item) => item.id === change.id)
      if (!target || !items) throw new InvalidRequest({ message: `no ${key} item ${change.id}` })
      if (key === "products" && target.role === "world")
        throw new InvalidRequest({ message: "world products are always enabled" })
      const flag = key === "products" ? "on" : "enabled"
      const exclusiveTag = kind === "pack" && key === "entries" && change.enabled ? target.tag : undefined
      let dirty = false
      const next = items.map((item) => {
        if (item === target) {
          if ((item[flag] ?? true) === change.enabled) return item
          dirty = true
          return { ...item, [flag]: change.enabled }
        }
        if (exclusiveTag && item.tag === exclusiveTag && item.enabled !== false) {
          dirty = true
          return { ...item, enabled: false }
        }
        return item
      })
      return dirty ? { ...owner, [key]: next } : owner
    }
    if (kind === "card") return { ok: true, card: cards.edit(CardId.make(id), update) }
    return data.packs.edit([id], false, ([pack]) => {
      const changed = update(pack)
      return { write: changed === pack ? [] : [changed], result: { ok: true as const, pack: changed } }
    })
  }
  /** What a client draws a card by (session.ts `cardView`, the meta at the top) under the player's rows and the story's
   *  persona, with no story the one the card is on (`personaFor`, answered as `persona`): the local row as it stands,
   *  the mounted packs by name, and the one merge. A client merges nothing. All of it from one view read (`r`). */
  const cardViewOf = (r: ViewRows, prepared: PreparedCard): CardView => {
    const picks = fetchedPicks(r)
    const c = prepared.card
    const local = r.local ?? { id: "local", name: c.id, card: c.id }
    const current = r.story
    const on = current
      ? { id: current.persona, yields: current.yields }
      : personaFor(c, local.persona, picks.defaultPersona)
    const picked = personaOf(on.id, on.yields, picks.persona)
    const rows = rowsOf(c.id, picked, current?.pack, picks)
    const { meta, ...rest } = cardView(prepared, rows)
    return {
      ...meta,
      ...rest,
      origin: r.card!.origin,
      local,
      pack: rows.pack?.id ?? null,
      persona: c.hasPlayerCharacter === false || (on.yields && hasCardPersona(c)) ? null : (picked?.id ?? null),
      cardPersonaLabel: personaLabel(c.persona) || undefined,
      personaChoice: on.yields ? "follow" : on.id == null ? "none" : "picked",
      follows: hasCardPersona(c) || c.hasPlayerCharacter === false ? null : picks.defaultPersona(),
    }
  }
  const row = (id: StoryId) => data.stories.get(id)
  const exists = (id: StoryId) => row(id) !== undefined
  /** A story's session and its turn, opened on its first request on the story's card, the same ones after. */
  const open = (id: StoryId) => {
    const had = sessions.get(id)
    if (had) return had
    const r = row(id)
    if (!r) throw new InvalidRequest({ message: `no story ${id}` })
    const cardId = cards.prepared(r.card).card.id
    const store = data.store<Logged>(id, logbook.traceLost)
    const session = makeSession({
      // the card as the shelf holds it now, and the player's rows as they stand: read on every request (runtime
      // session.ts `assemble`), so a workshop save or a pack toggle needs no new session
      card: () => cards.prepared(cardId),
      rows: () => {
        const current = row(id)
        return rowsOf(cardId, personaOf(current?.persona, current?.yields), current?.pack)
      },
      model,
      decision: (onExchange): BoundDecision | undefined => {
        const c = decision()
        if (!c?.enabled) return undefined
        if (c.mode === "native") return connectDecision(c, { onExchange }).model
        // A consumer can inspect the connection mode without looking up its provider or reading the vault.
        return {
          mode: c.mode,
          modelId: c.target.model,
          decide: (state, questions, options) =>
            Effect.suspend(() => {
              try {
                return connectDecision(c, { onExchange }).model.decide(state, questions, options)
              } catch (cause) {
                if (!(cause instanceof ConnectionError)) throw cause
                return Effect.fail(modelError(cause))
              }
            }),
        }
      },
      store,
      hat,
      policy,
    })
    const title = () => {
      const r = row(id)
      return { card: r?.cardTitle ?? cards.prepared(cardId).card.title ?? cardId, story: r?.title ?? null }
    }
    // a turn's end may leave one idle session too many: it counts against the cap from then on
    const turn = makeTurn(session, logbook.turn(id, title), () => sessions.evict())
    const opened = { session, turn, card: cardId }
    sessions.set(id, opened)
    return opened
  }
  const session = (id: StoryId): Session => open(id).session
  const timelineChange = (s: Session, { invalidated, node, ...change }: Change) => ({
    ...change,
    ...(node && { node: s.projectTimeline(node) }),
    ...(invalidated?.length && { updated: invalidated.map((id) => s.timelineNode(id)) }),
  })
  // Capture the session which produced the stream, even when its card is replaced before consumption.
  const events = (story: StoryId, s: Session, stream: Stream.Stream<Out>): Stream.Stream<PublicEvent> =>
    stream.pipe(
      Stream.filter((e) => e.kind !== "call" && e.kind !== "exchange"),
      Stream.map((e): PublicEvent => {
        if (e.kind === "error") {
          const failure = diagnose(e.cause)
          return {
            kind: "error",
            phase: e.phase,
            ...publicFailure(failure),
            code: failure.facts.code,
            ...(failure.facts.code === "internal" && { story, at: e.at }),
          }
        }
        if (e.kind !== "change") return e
        return { kind: "change", ...timelineChange(s, e) }
      }),
    )
  return {
    reportDefect: logbook.defect,
    /** The model a stage runs on and the fold policy, as every session reads them on its next request. */
    model,
    /** The install's default model as the routing has it, "provider / model" (the narrate stage's when no default is
     *  set); none when nothing is routed. Never throws: a pair whose provider is gone still names its ids. */
    defaultModel: (): string | undefined => {
      const r = routing()
      const pair = r.default ?? r.stages?.narrate
      if (!pair) return undefined
      const p = data.providers.list().find((x) => x.id === pair.provider)
      return `${p?.name || pair.provider} / ${pair.model}`
    },
    author: author(() => model("author")),
    checkpoints: {
      get: (kind: CheckpointKind, id: string) => readCheckpoint(kind, id).status,
      mutate: (kind: CheckpointKind, id: string, request: CheckpointMutation) => {
        const { object, state, status, origin } = readCheckpoint(kind, id)
        const decision = decideCheckpoint(state, request, Date.now())
        if (decision.code) throw new CheckpointRefused({ detail: decision })
        if (decision.action === "unchanged") return status
        if (decision.action === "pin") data.checkpoints.pin(kind, id, object, !!origin?.edited, decision.updatedAt)
        else revert(kind, id, data.checkpoints.body(decision.hash), origin, !!decision.originEdited)
        return readCheckpoint(kind, id).status
      },
    },
    policy,
    session,
    /** A story's turn in flight (turn.ts), beside its session. */
    turn: (id: StoryId): Turn => open(id).turn,
    submit: (id: StoryId, action: unknown) => {
      const { session, turn } = open(id)
      return events(id, session, turn.start(action))
    },
    attach: (id: StoryId) => {
      const { session, turn } = open(id)
      const at = turn.attach()
      return at && { ...at, events: events(id, session, at.events) }
    },
    stop: (id: StoryId) => open(id).turn.stop(),
    drop: (id: StoryId, node: NodeId) => {
      const { session, turn } = open(id)
      return timelineChange(session, turn.drop(node))
    },
    trace: (id: StoryId, node: NodeId) => {
      if (!session(id).log.nodes.has(node)) throw new InvalidRequest({ message: `no node ${node}` })
      return data.calls(id).get(node)
    },
    exists,
    /** Each card preference write replaces its own fields. */
    locals: {
      read: localOf,
      /** Every card on the shelf with its row, each as `read` answers it: two statements whatever the shelf holds
       *  (the app's library is a synchronous request a statement, #226). A row whose card is gone is left out. */
      all: (): Record<string, Local> => {
        const rows = new Map(data.locals.list().map((l) => [l.card, l]))
        return Object.fromEntries(
          cards.list().map((c) => [c.id, rows.get(c.id) ?? { id: "local", name: c.id, card: c.id }]),
        )
      },
      write: (card: CardId, value: unknown) => {
        const fields = readInput(decodeShelf, value)
        checkPersonaReference(fields.persona)
        return data.locals.edit(card, { ...fields, tags: fields.tags?.length ? fields.tags : undefined }, [
          "tags",
          "persona",
        ])
      },
      pack: (card: CardId, pack?: PackId | null, reuseStory?: StoryId) =>
        data.locals.edit(card, { pack }, ["pack"], reuseStory),
      names: (card: CardId, names: NonNullable<Local["names"]>) => {
        const { user: _user, ...bindings } = names
        return data.locals.edit(card, Object.keys(bindings).length ? { names: bindings } : {}, ["names"])
      },
    },
    toggle,
    calls: (id: StoryId) => data.calls(id),
    stories: {
      /** A row: its card, the player's title or none (the client prints "New story"), the star, the turns and the last
       *  one's input, the time, and `busy`: the phase of a turn in flight, or null. A card's stories all open on the
       *  same greeting, so no line of the text tells them apart: a name the player gave does, and the last line they
       *  wrote recalls where the story stands. Every card's when `card` is absent. */
      list: (card?: string): StoryRow[] =>
        data.stories.list(card).map((s) => ({ ...s, busy: sessions.peek(s.id)?.turn.busy ?? null })),
      useCardPack: (id: StoryId) => {
        if (sessions.peek(id)?.turn.busy) throw new Busy()
        if (!data.stories.useCardPack(id))
          throw new Refused({
            code: "cannot-reuse-story",
            message: "the card can only reuse an empty story",
            status: 409,
          })
      },
      /** One story's own metadata (`PATCH /stories/:id`): its name (empty or blank clears it: null, "never named"),
       *  its star, its persona (null: explicit none; `follow`: back on the card's persona or the install's default),
       *  its pack, each in force from its next request. Checked whole, then written and read back in one batch (one
       *  crossing of the app's bridge), so a refused field leaves every other one unwritten. The story's row as it now
       *  stands, read off its own head's line alone. */
      patch: (id: StoryId, { title, ...change }: StoryPatch): StoryRow => {
        const story = data.stories.patch(
          id,
          { ...change, ...(title !== undefined && { title: title?.trim() || null }) },
          storedOnly(change.persona),
        )
        if (!story) throw new NoStory({ id })
        return { ...story, busy: sessions.peek(id)?.turn.busy ?? null }
      },
      /** A new, empty story of `card`, on the persona the card is on (`personaFor`), copied: a later change of the
       *  card's pick or the install's default leaves it alone. Throws when there is no such card. */
      create: (card: CardId): StoryId => {
        if (card === FREE_CHAT_ID && !cards.has(card)) cards.ensureFreeChat()
        return data.stories.new(card)
      },
      /** Refused (throws) while a turn runs on the story: its writes would land on nothing. */
      del: (id: StoryId) => {
        if (!exists(id)) throw new InvalidRequest({ message: `no story ${id}` })
        if (sessions.peek(id)?.turn.busy) throw new Busy()
        data.stories.del(id)
        sessions.delete(id)
      },
      /** The batch cleanup: the card's own among `ids` go (any card's when it is absent), in one transaction, their
       *  sessions with them; another card's, a stranger's or a busy one's id is left alone. */
      delMany: (ids: readonly StoryId[], card?: string) => {
        const idle = ids.filter((id) => !sessions.peek(id)?.turn.busy)
        for (const id of data.stories.delMany(card, idle)) sessions.delete(id)
      },
      /** The stories (a card's, or every card's) that hold `q` on their head's line (data.ts `Hit`). The title is the
       *  client's to match. */
      search: (q: string, card?: string) => data.stories.search(card, q),
      /** One story whole for export.ts: its row, the card it is of (and its products, to name the 小剧场), and its log
       *  tree; none when there is no story. A card gone from the shelf exports the prose alone. */
      export: (id: StoryId): Exported | undefined => {
        const story = data.stories.list(undefined, id)[0]
        if (!story) return undefined
        const found = cards.list().find((c) => c.id === story.card)
        return {
          card: found ?? { id: story.card, title: story.card },
          story,
          snapshot: data.store<Logged>(id).read()!,
          products: found
            ? cardView(cards.prepared(story.card), rowsOf(story.card, undefined, story.pack)).layer.products
            : [],
        }
      },
    },
    /** What a client draws a card by (session.ts `cardView`, the meta at the top) under the player's rows and the story's
     *  persona, with no story the one the card is on (`personaFor`, answered as `persona`): the local row as it stands,
     *  the mounted packs by name, and the one merge. A client merges nothing. Throws on no card, on no story, and on a
     *  story of another card: the card asked for is the card answered, never the story's in its place. */
    view: (card: CardId, story?: StoryId): CardView => {
      const read = cards.view(story === undefined ? { cardId: card } : { storyId: story, cardId: card })
      if (!read.prepared) throw new Refused({ code: "no-card", message: `no card ${card}` })
      if (story !== undefined && !read.rows.story) throw new NoStory({ id: story })
      if (story !== undefined && read.rows.story?.card !== card)
        throw new InvalidRequest({ message: `story ${story} is not of card ${card}` })
      return cardViewOf(read.rows, read.prepared)
    },
    /** A story's card view (`GET /card`): the same, its card and rows read with the story in the one batch. */
    storyView: (story: StoryId): CardView => {
      const read = cards.view({ storyId: story })
      if (!read.rows.story) throw new NoStory({ id: story })
      if (!read.prepared) throw new Refused({ code: "no-card", message: `no card ${read.rows.story.card}` })
      return cardViewOf(read.rows, read.prepared)
    },
    hats: {
      list: listHats,
      /** Written under a name no other hat holds (library.ts `uniqueAssetName`): a colliding one is numbered, the same
       *  hat rewritten keeps its own. A delivery tool name not every model accepts is refused in plain words. */
      put: (h: Hat) => {
        const hat = checkedHat(
          h,
          Schema.is(HatId)(h.id) || !data.hats.list().some((old) => old.id === h.id) ? decodeHat : decodeStoredHat,
        )
        data.hats.put({ ...hat, name: uniqueAssetName(data.hats.list(), h.name, h.id) })
      },
      del: (id: string) => {
        data.hats.del(id)
        pruneHat(id)
      },
    },
    packs: {
      transfer: (body: unknown) => transferPack(data, body),
      /** By name, the install's default marked. */
      list: (): (Layer & { default?: true })[] => {
        const mark = data.packs.default()
        return data.packs.list().map((p) => (p.id === mark ? { ...p, default: true } : p))
      },
      /** Written; `default` true marks it the install's default, false clears the mark when it is this one's, absent
       *  leaves the mark as it is. A pack's id may not be a rank's name: `from` says which row an item came from; nor
       *  `base` or `harness`, the ranks of libraries before (sqlite.ts). */
      put: (value: unknown) => {
        const { default: mark, ...rest } = (value ?? {}) as { default?: unknown }
        const id = "id" in rest ? rest.id : undefined
        const existing = typeof id === "string" && !Schema.is(PackId)(id) && data.packs.get(id) !== undefined
        const r = readInput(existing ? decodeStoredLayer : decodeLayer, rest)
        if (["card", "local", "base", "harness"].includes(r.id))
          throw new InvalidRequest({ message: `${r.id}: a reserved id` })
        if (r.id.includes("/"))
          throw new InvalidRequest({ message: `${r.id}: a pack id has no / (it prefixes the pack's entry ids)` })
        data.packs.put(r, mark)
      },
      /** A settings copy with its own checkpoint. */
      fork: (source: string, fallbackName?: string) =>
        data.packs.edit([source], true, ([old], nameFor) => {
          const name = old.name.trim() || fallbackName?.trim()
          if (!name) throw new InvalidRequest({ message: "a copy of an unnamed pack needs a name" })
          const copy = {
            ...old,
            id: PackId.make(crypto.randomUUID()),
            name: nameFor(name),
          }
          return { write: [copy], result: copy }
        }),
      del: data.packs.del,
    },
    /** The vault as the wire lists it: never a value (that is `value`, one key on request). A provider naming a deleted secret has no key. */
    secrets: {
      list: () => data.secrets.list().map(secretView),
      /** The type is the caller's (the vault's own menu), else read off the key (`secretType`). */
      add: (s: Omit<Secret, "id" | "type"> & { type?: Secret["type"] }) => {
        const made = { id: SecretId.make(crypto.randomUUID()), ...s, type: s.type ?? secretType(s.value) }
        data.secrets.put(made)
        return secretView(made)
      },
      /** A name or type changed, and the value when one is given (a retyped key); the hint follows it, and so does
       *  the type when the caller gave none: the key says what it is. */
      set: (id: SecretId, s: { name: string; type?: Secret["type"]; value?: string }) => {
        const old = data.secrets.list().find((x) => x.id === id)
        if (!old) throw new InvalidRequest({ message: `no secret ${id}` })
        const type = s.type ?? (s.value !== undefined ? secretType(s.value) : old.type)
        data.secrets.put({ ...old, name: s.name, type, ...(s.value !== undefined && { value: s.value }) })
      },
      del: data.secrets.del,
      /** The one key that leaves: GET /secrets/<id>/value, the owner's reveal or copy. */
      value: (id: SecretId): string | undefined => data.secrets.list().find((x) => x.id === id)?.value,
    },
    providers: {
      list: data.providers.list,
      /** Written; a routing pair on a model it no longer lists is cleared (a disabled provider's pairs stay: it can be
       *  switched back on). */
      put: (p: Provider) => {
        data.providers.put(p)
        prune((pair) => pair.provider !== p.id || p.models.some((m) => m.id === pair.model))
      },
      /** Gone, and from the routing: a stage that ran on it follows the default again, or the environment's model. */
      del: (id: ProviderId) => {
        data.providers.del(id)
        prune((pair) => pair.provider !== id)
      },
      /** The provider's model list from every endpoint it has (`listings`), merged by id in listing order, each with
       *  the format it goes under when it is off the default (`formatFor`). A model's formats are what its listing
       *  says (`supported_endpoints`), else the formats of the endpoint that listed it: a model only the OpenAI host
       *  lists goes under openai-compatible without the gateway's field. A listing that fails is left out while
       *  another answers (the connectivity tag names it); all failing is the first's error. Read only: the sync
       *  drawer writes the format into the entries it adds, and offers to on the ones already there. */
      models: async (id: string): Promise<ListedModel[]> => {
        const p = providerOf(id)
        const groups = listings(id)
        const got = await Promise.allSettled(groups.map((g) => listModels(g.c, { fetch: network(g.c) })))
        const merged = new Map<ModelId, Format[]>()
        got.forEach((r, i) => {
          if (r.status !== "fulfilled") return
          for (const m of r.value) {
            const formats = m.formats ?? groups[i].formats
            merged.set(ModelId.make(m.id), [...new Set([...(merged.get(ModelId.make(m.id)) ?? []), ...formats])])
          }
        })
        if (!merged.size) {
          const failed = got.find((r) => r.status === "rejected")
          if (failed) {
            const cause: unknown = failed.reason
            const message = cause instanceof Error ? cause.message : String(cause)
            throw new ModelError({ message, cause, fault: { code: "upstream", message: mask(message) } })
          }
        }
        return [...merged].map(([id, formats]) => {
          const format = formatFor(p, formats)
          return { id, ...(format && { format }) }
        })
      },
      /** Minimal requests, each a Probe (a completed probe is one whatever it found; what throws here is the provider's
       *  configuration: no key, no endpoint, a bad URL). With a model, one request for a short answer using the model's
       *  own format and settings (no effort override, no ceiling but the entry's own). Without, the listing from every endpoint the provider has: one request per distinct listing
       *  URL (two formats on one address share a probe, sent under the default format's auth), the default's first. */
      test: async (id: string, model?: string): Promise<Probe[]> => {
        const p = providerOf(id)
        if (model !== undefined) {
          const c = probe(id, p.models.find((m) => m.id === model) ?? { id: ModelId.make(model) })
          return [
            await probed([c.format], plan(c.format, c.endpoint, c.model).generate, async (onTrace) => {
              const failed = await Effect.runPromise(
                text(bind(c, { onTrace, fetch: network(c) }), [{ role: "user", content: "Hi" }]).pipe(
                  Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }),
                ),
              )
              if (failed) throw failed
            }),
          ]
        }
        return Promise.all(
          listings(id).map((g) =>
            probed(g.formats, g.url, (onTrace) => listModels(g.c, { onTrace, fetch: network(g.c) })),
          ),
        )
      },
    },
    network: data.network,
    routing: { read: routing, write: data.routing.write },
    /** The decision setting owns the native connection or points at an explicitly selected provider/model. */
    decision: {
      read: decision,
      write: (c: DecisionConfig) => data.decision.write(c),
      /** The model, when it is switched on and has what it needs; what is missing throws, naming it. */
      model: (o?: CompileOptions): BoundDecision => {
        const c = decision()
        if (!c?.enabled) throw new InvalidRequest({ message: "decision model: not enabled" })
        return connectDecision(c, o).model
      },
      /** One minimal real request (a yes/no question about one word) as a Probe, enabled or not; a 400's worth of
       *  configuration (nothing saved, no key, no model) throws instead. */
      test: async () => {
        const c = decision()
        if (!c) throw new InvalidRequest({ message: "decision model: not configured" })
        let trace: (t: Trace) => void = () => {}
        const { model, url } = connectDecision(c, { onTrace: (t) => trace(t) })
        const result = await probed([], url, async (onTrace) => {
          trace = onTrace
          const failed = await Effect.runPromise(
            probeDecision(model).pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined })),
          )
          if (failed) throw failed
        })
        return { ...result, mode: model.mode, model: model.modelId }
      },
    },
    /** The model-name table in force (names.ts). */
    names: () => names(data),
    /** The install's cards (shelf.ts) and the card libraries it knows (depot.ts). */
    cards,
    depots: depots({ data, shelf: cards, fetch }),
    /** One card by its own link: fetched once, through the same gate as a file, the link kept as its origin. */
    importLink: async (url: string, { replace = false } = {}) =>
      cards.install(
        await readHttps(url.trim(), { fetch, code: "link-unreadable" }),
        { via: "link", url: url.trim() },
        { replace },
      ),
    /** Read-only Stage 1 (`narrate`) Prompt Tree preview of one facet (hat, card or story), with zero DB writes or LLM
     *  calls. */
    preview: (raw: unknown): PreviewNarrateResult => {
      const req = readInput(decodePreviewRequest, raw)

      const readCard = (id: CardId): PreparedCard => {
        if (cards.has(id)) return cards.prepared(id)
        if (id === FREE_CHAT_ID) return FREE_CHAT_PREPARED
        throw new PreviewError({ status: 404, message: `no card ${id}`, code: "no-card" })
      }

      const assumed = (a: Assumed) => ({
        ...(a.assumedReads !== undefined && { assumedReads: a.assumedReads }),
        ...(a.assumedMust !== undefined && { assumedMust: a.assumedMust }),
        ...(a.assumedMay !== undefined && { assumedMay: a.assumedMay }),
        ...(a.assumedTone !== undefined && { assumedTone: a.assumedTone }),
      })
      const packNamesOf = (rows: Rows) => (rows.pack ? { [rows.pack.id]: rows.pack.name } : {})

      // A card facet: an unsaved candidate or a card on the shelf, at an opening, its persona the card's own.
      const atCard = (req: Extract<PreviewRequest, { facet: "card" }>) => {
        let card: Card | PreparedCard
        let cardId: CardId
        if (req.candidateCard !== undefined) {
          const { card: checked, diagnostics } = validateCard(req.candidateCard)
          const errors = diagnostics.filter((d) => d.level === "error")
          if (!checked || errors.length)
            throw new PreviewError({
              status: 400,
              message:
                errors.map((d) => `${d.level} ${d.rule} ${d.path}: ${d.message}`).join("\n") ||
                "invalid candidate card",
              code: "invalid-candidate",
            })
          card = checked
          cardId = req.cardId ?? card.id
        } else if (req.cardId !== undefined) {
          cardId = req.cardId
          card = readCard(cardId)
        } else throw new PreviewError({ status: 400, message: "a card facet names a cardId or a candidateCard" })
        const on = personaFor(preparedOf(card).card, data.locals.get(cardId)?.persona)
        const rows = rowsOf(cardId, personaOf(on.id, on.yields))
        return {
          facet: "card" as const,
          card,
          cardId,
          rows,
          packNames: packNamesOf(rows),
          ...(req.greetingIndex !== undefined && { greetingIndex: req.greetingIndex }),
          ...(req.fields !== undefined && { fields: req.fields }),
          ...(req.events !== undefined && { events: req.events }),
          ...assumed(req),
        }
      }

      // A story facet: the story's card, persona and pack as the story holds them, and its path to the node.
      const atStory = (req: Extract<PreviewRequest, { facet: "story" }>) => {
        const storyRow = row(req.storyId)
        if (!storyRow) throw new PreviewError({ status: 404, message: `no story ${req.storyId}` })
        // an open story previews off its session: the log in memory and its settlement caches, no node read
        const cached = sessions.peek(req.storyId)
        const log = cached ? cached.session.log : Log.of(data.store<Logged>(req.storyId).read())
        if (!cached) {
          for (const t of log.nodes.values())
            if (!t.changes || !t.deliveries || !t.opportunities || "settlementStatus" in t || "passageStatus" in t)
              throw new Error(
                "unsupported story format (requires transactions and delivery snapshots); export or migrate it before opening",
              )
        }
        const nodeId = req.nodeId === undefined ? log.head : req.nodeId
        if (nodeId !== null && !log.nodes.has(nodeId))
          throw new PreviewError({ status: 404, message: `no node ${nodeId}` })
        const cardId = storyRow.card
        const rows = rowsOf(cardId, personaOf(storyRow.persona, storyRow.yields), storyRow.pack)
        return {
          facet: "story" as const,
          card: readCard(cardId),
          cardId,
          rows,
          packNames: packNamesOf(rows),
          storyId: req.storyId,
          ...(cached && { memo: cached.session.memo }),
          nodeId,
          storyPath: nodeId === null ? [] : Log.chain(log, nodeId),
          branchHead: log.head,
          ...assumed(req),
        }
      }

      const at = req.facet === "hat" ? { facet: "hat" as const } : req.facet === "card" ? atCard(req) : atStory(req)

      const r = pinned ? {} : routing()
      const pair = r.stages?.narrate ?? r.default
      let entry: ReturnType<typeof routedEntry> | undefined
      let routeError: ConnectionError | undefined
      if (pair) {
        try {
          entry = routedEntry(pair)
          // what a send would refuse (disabled, no endpoint, no key, a bad URL): the entry still says its format and
          // capabilities, and the refusal is a diagnostic
          connection(entry.p, entry.m, secretOf(entry.p))
        } catch (error) {
          if (!(error instanceof ConnectionError)) throw error
          routeError = error
        }
      }
      const envModel = pair ? undefined : env?.("narrate")

      let wornHat: Hat | undefined
      if (req.candidateHat !== undefined) {
        try {
          // an unsaved hat in the shape a save would store; a tool name a save would refuse is refused here alike
          wornHat = normalizeHatDelivery(decodeHat(req.candidateHat))
          const problem = hatToolProblem(wornHat)
          if (problem) throw new InvalidRequest({ message: `hat "${wornHat.name}": ${problem}` })
        } catch (err) {
          throw new PreviewError({
            status: 400,
            message: err instanceof Error ? err.message : String(err),
            code: "invalid-candidate",
          })
        }
      } else if (req.hatId === null) {
        wornHat = undefined
      } else if (req.hatId !== undefined) {
        wornHat = hat(req.hatId)
        if (!wornHat) throw new PreviewError({ status: 404, message: `no hat ${req.hatId}` })
      } else {
        const routedHatId = pair ? hatFor(r, "narrate") : envModel?.hat
        wornHat = routedHatId !== undefined ? hat(routedHatId) : undefined
      }

      let meta: PreviewConnectionMeta
      if (entry) {
        const { p, m } = entry
        const format = m.format ?? p.defaultFormat
        const caps = capabilities({ format, capabilities: m.capabilities })
        meta = {
          format,
          prefill: caps.prefill,
          tools: caps.tools,
          deliver: wornHat?.deliver ?? "text",
          reasoningBack: caps.reasoningBack,
          ttl: p.cacheTtl,
          contextTokens: m.contextTokens,
          ...(r.foldThreshold !== undefined && { foldThreshold: r.foldThreshold }),
          providerId: p.id,
          providerName: p.name,
          modelId: m.id,
          routingSource: r.stages?.narrate ? "stage" : "default",
        }
      } else if (envModel) {
        meta = {
          format: envModel.format,
          prefill: envModel.prefill,
          tools: envModel.tools ?? true,
          deliver: wornHat?.deliver ?? "text",
          reasoningBack: envModel.reasoningBack ?? false,
          ttl: envModel.ttl,
          routingSource: "env",
        }
      } else {
        meta = {
          prefill: true,
          tools: true,
          deliver: wornHat?.deliver ?? "text",
          reasoningBack: true,
          routingSource: "none",
        }
      }
      const preview = previewNarrate({
        ...at,
        policy: policy(), // the one the next turn and GET /nodes fold by
        ...(wornHat && { hat: wornHat }),
        connection: wornHat ? { ...meta, hatId: wornHat.id, hatName: wornHat.name } : meta,
        ...(req.input !== undefined && { input: req.input }),
      })
      if (!routeError) return preview
      return {
        ...preview,
        diagnostics: [
          ...preview.diagnostics,
          { level: "warn", code: "connection_unavailable", message: routeError.message },
        ],
      }
    },
    personas: {
      /** By name, the install's default marked. */
      list: (): Persona[] => {
        const mark = data.personas.fallback()
        return data.personas.list().map((p) => (p.id === mark ? { ...p, default: true } : p))
      },
      /** Written; `default` true marks it the install's default, false clears the mark when it is this one's, absent
       *  leaves the mark as it is. The first persona the install has takes the mark unless told not to. */
      put: ({ default: mark, ...p }: Persona) => {
        const first = data.personas.list().length === 0
        data.personas.put(p)
        if (mark ?? first) data.personas.mark(p.id)
        else if (mark === false && data.personas.fallback() === p.id) data.personas.mark(null)
      },
      /** Gone from the table, from the install's default, and from every story and card pick it was on: the card's own
       *  persona is back in force there, or the default on a card that follows it. */
      del: data.personas.del,
    },
  }
}
export type Library = ReturnType<typeof library>
