import {
  CardId,
  HatId,
  ModelId,
  NodeId,
  PackId,
  PersonaId,
  ProviderId,
  type RunId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import { turnNoteHashes } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import { readInput } from "./request-input.ts"
import { mask, modelError, ModelError } from "@effect-tavern/provider"
import { diagnose, publicFailure } from "./failure.ts"
import { InvalidRequest, NoStory } from "./errors.ts"
// The library behind the wire: stories, personas, packs, cards, and turns over `data.ts`.
// Each request names its story (`x-tavern-story`); `session(id)` opens it on demand from the cache.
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
// turn's calls with the nodes they belong to (sqlite-stories.ts `store`). A library given none has a silent one (nothing is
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
  connection,
  ConnectionError,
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
import { decodeLayer, decodeStoredLayer, type Layer, type Local, type Rows } from "@effect-tavern/runtime/src/layer.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { LocalMetadataPayload, type StoryPatchPayload } from "@effect-tavern/runtime/src/api.ts"
import { prepareCard, preparedOf, type PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import type { RunCodeModeEffect } from "@effect-tavern/runtime/src/sandbox/index.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import type { RouteModels } from "@effect-tavern/runtime/src/capabilities/router.ts"
import { windowBudget, type WindowBudget, type WindowView } from "@effect-tavern/runtime/src/budget.ts"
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
import type { Failure, RunStart, TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import type { Data } from "./data.ts"
import type { ViewRows } from "./sqlite-view.ts"
import { leasedMediaCas, memoryMediaCas, type MediaCas } from "./media-cas.ts"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { bundleAssetPaths } from "@effect-tavern/runtime/src/media.ts"
import { depots, type LocalDepotProvider } from "./depot.ts"
import { openLogbook, type Logbook } from "./logbook.ts"
import type { Exported } from "./export.ts"
import { names, pull } from "./names.ts"
import { decisionConnection, modelEntry } from "./connections.ts"
import { outbound } from "./proxy-host.ts"
import { readHttpsBytes } from "./remote.ts"
import { bytesSource } from "./read-source-https.ts"
import { BUNDLE_UPLOAD_BYTES } from "@effect-tavern/runtime/src/library.ts"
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
import type { Activity, Origin } from "@effect-tavern/runtime/src/library.ts"
import { Busy, makeTurn, type Out, type Turn } from "./turn.ts"
import { SESSIONS, sessionCache } from "./session-cache.ts"

type StoryPatch = typeof StoryPatchPayload.Type
export type PublicError = Failure & { kind: "error"; code: Code; phase: Phase }
export type PublicEvent = TimelineEvent | PublicError | RunStart

/** No pair for the stage and no environment model. Its `code` rides the stream's `error` event (serve.ts), so the client
 *  offers its way into Settings → 默认模型 without reading the message; a pair with no connection (providers.ts
 *  `ConnectionError`) rides it the same way, into Settings → 服务商, and every other failure by its fault code. */
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
export { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { PreviewError } from "./errors.ts"
import { PreviewAssumed, PreviewRequest } from "@effect-tavern/runtime/src/preview-request.ts"
const FREE_CHAT_PREPARED = prepareCard(
  { id: CardId.make(FREE_CHAT_ID), title: "自由对话", fiction: [], greetings: [], lore: [], guard: [] },
  0,
)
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
  preparePure,
  runCodeModeEffect,
  media = memoryMediaCas(),
  localDepot,
}: {
  data: Data
  /** The pool of cards' bundle files (media-cas.ts): a directory for a server, the app's own, a test's memory. */
  media?: MediaCas
  /** Local directory card library backend (CLI/server hosts only; omitted in browser/WebView bundles). */
  localDepot?: LocalDepotProvider
  model?: (phase: Phase, onExchange?: CompileOptions["onExchange"]) => Model
  pinned?: boolean
  fetch?: Fetch
  logbook?: Logbook
  sessionCap?: number
  preparedBytes?: number
  preparePure?: (source: string) => PureInvoker
  runCodeModeEffect?: RunCodeModeEffect
}) => {
  const pureOpt = preparePure ? { preparePure } : undefined
  const pool = leasedMediaCas(media)
  // bytes go after the pointers: a write's GC hands what it released to the leased pool once committed
  data.media.onRelease((hashes) => void pool.deleteMany(hashes.map((h) => ObjectId.make(h))).catch(() => {}))
  const network =
    (c: { proxy?: string | false }): Fetch =>
    (input, init) =>
      outbound(input, init, c.proxy ?? data.network.read() ?? undefined)
  const fetch = cardFetch ?? network({})
  const liveCards = new Map<CardId, number>()
  const sessions = sessionCache<StoryId, { session: Session; turn: Turn; card: CardId }>({
    capacity: sessionCap,
    pinned: (s) => s.turn.pinned,
    dropped: (s) => {
      s.turn.abort()
      const n = (liveCards.get(s.card) ?? 0) - 1
      if (n <= 0) liveCards.delete(s.card)
      else liveCards.set(s.card, n)
      cards.trim()
    },
  })
  const cards = shelf(data, {
    removing: (card) => {
      for (const [id, s] of sessions.entries()) {
        if (s.card !== card) continue
        s.turn.abort()
        sessions.delete(id)
      }
    },
    // a card's pipeline may have closed a dream in flight on a story of it
    updated: (card) => {
      for (const s of sessions.values()) if (s.card === card) s.turn.policyChanged()
    },
    live: (card) => liveCards.has(card),
    media: pool,
    ...(preparedBytes !== undefined && { budget: preparedBytes }),
    ...pureOpt,
  })
  const routing = (): Routing => (data.routing.read() as Routing | undefined) ?? {}
  const providerOf = (id: string): Provider => {
    const p = data.providers.get(id)
    if (!p) throw new ConnectionError({ code: "provider-missing", message: `no provider ${id}` })
    return p
  }
  const secretOf = (id?: SecretId) => (id === undefined ? undefined : data.secrets.get(id))
  const decision = (): DecisionConfig | undefined => data.decision.read() as DecisionConfig | undefined
  /** The hat id a routed phase wears: narrate + review stages (polish, record) only; an explicit null opts out
   *  of the main hat, undefined inherits it, and non-hat stages stay bare. */
  const hatFor = (r: Routing, phase: Phase | "author"): string | undefined => {
    if (phase !== "narrate" && phase !== "polish" && phase !== "record") return undefined
    const stageHat = r.stages ? r.stageHats?.[phase] : undefined
    return stageHat === null ? undefined : (stageHat ?? r.hat)
  }
  const routedEntry = (pair: Pair) => {
    const p = providerOf(pair.provider)
    return { p, m: modelEntry(p, pair.model) }
  }
  const connectDecision = (config: DecisionConfig, options?: CompileOptions) =>
    decisionConnection(config, { providerOf, secretOf, network }).connect(options)
  /** A pair as the session runs it: the flattened connection, bound, wearing the routing's hat. */
  const resolve = (pair: Pair, hatId: string | undefined, onExchange?: CompileOptions["onExchange"]): Model => {
    const { p, m } = routedEntry(pair)
    const conn = connection(p, m, secretOf(p.secret))
    return bind(hatId !== undefined ? { ...conn, hat: hatId } : conn, { onExchange, fetch: network(conn) })
  }
  const activeRouting = () => (pinned ? {} : routing())
  /** The decision model as a run binds it, when the setting is on. */
  const boundDecision = (onExchange?: CompileOptions["onExchange"]): BoundDecision | undefined => {
    const c = decision()
    if (!c?.enabled) return undefined
    // Both native and LLM modes resolve lazily on decide(): inspecting mode or modelId never reads the vault,
    // and broken connections report through the same ModelError surface regardless of mode.
    return {
      mode: c.mode,
      modelId: c.mode === "native" ? c.model.trim() : c.target.model,
      connection: c.mode === "native" ? JSON.stringify([c.driver, c.url, c.secret]) : c.target.provider,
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
  }
  /** The models a capability called alone runs on: each call on its stage's route, as a story's would be; every call
   *  on the route of the stage `route` names; or every call on `pair`, a model a provider here lists (wearing the
   *  routing's hat for the stage). The keys stay here: a caller names, it never hands in. */
  const capabilityModels = ({ route, pair }: { route?: Phase; pair?: Pair } = {}): RouteModels => {
    const decided = boundDecision()
    return {
      model: (phase) => (pair ? resolve(pair, hatFor(activeRouting(), route ?? phase)) : model(route ?? phase)),
      ...(decided && { decision: decided }),
      hat,
    }
  }
  const model = (phase: Phase | "author", onExchange?: CompileOptions["onExchange"]): Model => {
    const r = activeRouting()
    const pair = r.stages?.[phase] ?? r.default
    if (pair) return resolve(pair, hatFor(r, phase), onExchange)
    if (!env) throw new NoModel()
    return env(phase === "author" ? "record" : phase, onExchange)
  }
  /** The window's budget (runtime budget.ts) off the narrate pair's entry and the player's ceiling, read on every fold;
   *  never throwing (`GET /nodes` folds on a fresh install too): no pair, no entry, or pinned, the default model. */
  const budgetOf = (id?: StoryId): WindowBudget => {
    const r = routing()
    const pair = pinned ? undefined : (r.stages?.narrate ?? r.default)
    const m = pair && data.providers.get(pair.provider)?.models.find((x) => x.id === pair.model)
    return windowBudget(m || {}, { install: r.budget, story: id === undefined ? undefined : row(id)?.budget })
  }
  /** The routing row without the pairs `keep` refuses; written only when something went. */
  const prune = (keep: (pair: Pair) => boolean) => {
    const r = routing()
    const stages = Object.entries(r.stages ?? {}).filter(([, v]) => v && keep(v))
    const lost = (r.default && !keep(r.default)) || stages.length !== Object.keys(r.stages ?? {}).length
    if (!lost) return
    const { default: main, stages: _, ...rest } = r
    data.routing.write({
      ...rest,
      ...(main && keep(main) && { default: main }),
      ...(r.stages && { stages: Object.fromEntries(stages) }),
    })
  }
  /** Clear a deleted hat id from the routing row; written only when it was referenced. */
  const pruneHat = (id: string) => {
    const r = routing()
    const stageHats = Object.entries(r.stageHats ?? {}).filter(([, v]) => v !== id)
    const lost = r.hat === id || stageHats.length !== Object.keys(r.stageHats ?? {}).length
    if (!lost) return
    const { hat, stageHats: _, ...rest } = r
    data.routing.write({
      ...rest,
      ...(hat !== undefined && hat !== id && { hat }),
      ...(stageHats.length > 0 && { stageHats: Object.fromEntries(stageHats) }),
    })
  }
  /** A provider probed whether or not it is enabled (the player tests before switching it on), on a model entry of its
   *  own or a bare id, with the one fetch traced. */
  const probe = (id: string, m: ModelEntry) => {
    const p = providerOf(id)
    return connection({ ...p, enabled: true }, m, secretOf(p.secret))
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
    persona: (id) => data.personas.get(id),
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
    find: Picks["persona"] = (id) => data.personas.get(id),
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
  const hat = (id: string) => {
    const found = data.hats.get(id)
    return found ? normalizeHatDelivery(found) : undefined
  }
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
    const rev = kind === "card" ? cards.revisionOf(saved.raw) : undefined
    const state = { working: { hash: object.hash, originEdited: !!saved.origin?.edited }, anchor: saved.anchor, rev }
    const status = { standing: deriveStanding(object.hash, saved.anchor), ...(rev !== undefined && { rev }) }
    return { object, state, status, origin: saved.origin, value: saved.value }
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
    if (storedOnly(id) && !data.personas.get(id)) throw new InvalidRequest({ message: "Invalid persona ID" })
  }
  const decodeShelf = Schema.decodeUnknownSync(LocalMetadataPayload)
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
    // the wire still names a theater toggle `products` (api.ts TogglePayload)
    const key =
      change.kind === "products" ? "theaters" : kind === "card" && change.kind === "entries" ? "lore" : change.kind
    const update = <O extends Card | Layer>(owner: O) => {
      const source: Partial<
        Record<typeof key, readonly { id: string; tag?: string; on?: boolean; enabled?: boolean }[]>
      > = owner
      const items = source[key]
      const target = items?.find((item) => item.id === change.id)
      if (!target || !items) throw new InvalidRequest({ message: `no ${key} item ${change.id}` })
      const flag = key === "theaters" ? "on" : "enabled"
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
  const resolveRows = (
    card: Card,
    cardId: CardId,
    story?: { persona: PersonaId | null; yields: boolean; pack?: PackId | null },
    picks: Picks = tablePicks(cardId),
  ) => {
    const on = story
      ? { id: story.persona, yields: story.yields }
      : personaFor(card, picks.local()?.persona, picks.defaultPersona)
    const picked = personaOf(on.id, on.yields, picks.persona)
    return { on, picked, rows: rowsOf(cardId, picked, story?.pack, picks) }
  }
  /** What a client draws a card by (session.ts `cardView`, the meta at the top) under the player's rows and the story's
   *  persona, with no story the one the card is on (`personaFor`, answered as `persona`): the local row as it stands,
   *  the mounted packs by name, the one merge, and with a story the plan at its head (session.ts `plan`). A client
   *  merges nothing. All of it from one view read (`r`). */
  const cardViewOf = (r: ViewRows, prepared: PreparedCard): CardView => {
    const picks = fetchedPicks(r)
    const c = prepared.card
    const local = r.local ?? { id: "local", name: c.id, card: c.id }
    const { on, picked, rows } = resolveRows(c, c.id, r.story, picks)
    const { meta, ...rest } = cardView(prepared, rows)
    return {
      ...meta,
      ...rest,
      origin: r.card!.origin,
      ...(r.assets && { assets: r.assets }),
      local,
      pack: rows.pack?.id ?? null,
      persona: c.hasPlayerCharacter === false || (on.yields && hasCardPersona(c)) ? null : (picked?.id ?? null),
      cardPersonaLabel: personaLabel(c.persona) || undefined,
      ...(r.story && { plan: session(r.story.id).plan(rows, r.story.policy ?? undefined) }),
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
      decision: boundDecision,
      store,
      hat,
      policy: () => budgetOf(id),
      evidence: data.evidence(id),
      storyPolicy: () => row(id)?.policy ?? undefined,
      ...(runCodeModeEffect && { runCodeModeEffect }),
    })
    const title = () => {
      const r = row(id)
      return { card: r?.cardTitle ?? cards.prepared(cardId).card.title ?? cardId, story: r?.title ?? null }
    }
    // a turn's end may leave one idle session too many: it counts against the cap from then on
    const turn = makeTurn(
      session,
      logbook.turn(id, title),
      () => sessions.evict(),
      () => void model("direct"),
    )
    const opened = { session, turn, card: cardId }
    liveCards.set(cardId, (liveCards.get(cardId) ?? 0) + 1)
    sessions.set(id, opened)
    return opened
  }
  const session = (id: StoryId): Session => open(id).session
  const activity = (id: StoryId): Activity => sessions.peek(id)?.turn.activity ?? { busy: null }
  const timelineChange = (s: Session, { invalidated, node, nodes: _nodes, ...change }: Change) => ({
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
  const eachTurn = (f: (t: Turn) => Effect.Effect<void>) =>
    Effect.suspend(() =>
      Effect.forEach([...sessions.values()], ({ turn }) => f(turn), { concurrency: "unbounded", discard: true }),
    )
  return {
    reportDefect: logbook.defect,
    capabilityModels,
    /** The code sandbox card code runs in (QuickJS, with its limits), when the host has one. */
    sandbox: preparePure && runCodeModeEffect ? { preparePure, runCodeMode: runCodeModeEffect } : undefined,
    /** The model a stage runs on and the fold policy, as every session reads them on its next request. */
    model,
    /** The install's default model as the routing has it, "provider / model" (the narrate stage's when no default is
     *  set); none when nothing is routed. Never throws: a pair whose provider is gone still names its ids. */
    defaultModel: (): string | undefined => {
      const r = routing()
      const pair = r.default ?? r.stages?.narrate
      if (!pair) return undefined
      const p = data.providers.get(pair.provider)
      return `${p?.name || pair.provider} / ${pair.model}`
    },
    author: author(() => model("author"), pureOpt),
    checkpoints: {
      get: (kind: CheckpointKind, id: string) => readCheckpoint(kind, id).status,
      mutate: (kind: CheckpointKind, id: string, request: CheckpointMutation) => {
        const { object, state, status, origin, value } = readCheckpoint(kind, id)
        const decision = decideCheckpoint(state, request, Date.now())
        if (decision.code) throw new CheckpointRefused({ detail: decision })
        if (decision.action === "unchanged") return status
        if (decision.action === "pin") {
          data.checkpoints.pin(
            kind,
            id,
            object,
            !!origin?.edited,
            decision.updatedAt,
            state.anchor?.hash,
            kind === "card" ? bundleAssetPaths((value as Card).catalogs) : undefined,
          )
          const anchor = { hash: object.hash, updatedAt: decision.updatedAt, originEdited: !!origin?.edited }
          return { standing: deriveStanding(object.hash, anchor), ...(state.rev !== undefined && { rev: state.rev }) }
        }
        revert(kind, id, data.checkpoints.body(decision.hash), origin, !!decision.originEdited)
        return readCheckpoint(kind, id).status
      },
    },
    session,
    abort: () => {
      for (const { turn } of sessions.values()) turn.abort()
    },
    close: eachTurn((t) => t.close),
    drain: eachTurn((t) => t.drain),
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
    stop: (id: StoryId, runId?: RunId) => open(id).turn.stop(runId),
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
      /** Every card on the shelf with its row, each as `read` answers it: one statement whatever the shelf holds
       *  (the app's library is a synchronous request a statement, #226). A row whose card is gone is left out. */
      all: (): Record<string, Local> => data.locals.all(),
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
      list: (card?: string): StoryRow[] => data.stories.list(card).map((s) => ({ ...s, ...activity(s.id) })),
      useCardPack: (id: StoryId) => {
        if (sessions.peek(id)?.turn.busy) throw new Busy()
        if (!data.stories.useCardPack(id))
          throw new Refused({
            code: "cannot-reuse-story",
            message: "the card can only reuse an empty story",
            status: 409,
          })
      },
      /** One story's own metadata (`PATCH /stories/:id`): title (blank clears to null), star, persona (null: none;
       *  `follow`: card/default), pack, the stage policy (whole; null clears; closing dream ends one in flight) and the
       *  window ceiling (null: the install's). Checked whole, written in one batch, returning the row off its head. */
      patch: (id: StoryId, { title, ...change }: StoryPatch): StoryRow => {
        const next = { ...change, ...(title !== undefined && { title: title?.trim() || null }) }
        const story = data.stories.patch(id, next, storedOnly(change.persona))
        if (!story) throw new NoStory({ id })
        if (change.policy !== undefined) sessions.peek(id)?.turn.policyChanged()
        return { ...story, ...activity(id) }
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
      /** One story whole for export.ts: its row, the card it is of (and its theaters, to name the 小剧场), and its log
       *  tree; none when there is no story. A card gone from the shelf exports the prose alone. */
      export: (id: StoryId): Exported | undefined => {
        const story = data.stories.list(undefined, id)[0]
        if (!story) return undefined
        const found = data.cards.row(story.card)
        const snapshot = data.store<Logged>(id).read()!
        return {
          card: found ?? { id: story.card, title: story.card },
          story,
          snapshot,
          notes: data.evidence(id).readNoteBodies(snapshot.nodes.flatMap(turnNoteHashes)),
          theaters: found
            ? cardView(cards.prepared(story.card), rowsOf(story.card, undefined, story.pack)).layer.theaters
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
      put: (h: Hat): Hat[] => {
        const existing = data.hats.list()
        const hat = checkedHat(
          h,
          Schema.is(HatId)(h.id) || !existing.some((old) => old.id === h.id) ? decodeHat : decodeStoredHat,
        )
        return data.hats.putAndList({ ...hat, name: uniqueAssetName(existing, h.name, h.id) }).map(normalizeHatDelivery)
      },
      del: (id: string) => {
        data.hats.del(id)
        pruneHat(id)
      },
    },
    packs: {
      transfer: (body: unknown) => transferPack(data, body),
      /** By name, the install's default marked. */
      list: (): (Layer & { default?: true })[] => data.packs.listMarked(),
      /** Written; `default` true marks it the install's default, false clears the mark when it is this one's, absent
       *  leaves the mark as it is. A pack's id may not be a rank's name: `from` says which row an item came from; nor
       *  `base` or `harness`, the ranks of libraries before (sqlite-overlay.ts). */
      put: (value: unknown): (Layer & { default?: true })[] => {
        const { default: mark, ...rest } = (value ?? {}) as { default?: unknown }
        const id = "id" in rest ? rest.id : undefined
        const existing = typeof id === "string" && !Schema.is(PackId)(id) && data.packs.get(id) !== undefined
        const r = readInput(existing ? decodeStoredLayer : decodeLayer, rest)
        if (["card", "local", "base", "harness"].includes(r.id))
          throw new InvalidRequest({ message: `${r.id}: a reserved id` })
        if (r.id.includes("/"))
          throw new InvalidRequest({ message: `${r.id}: a pack id has no / (it prefixes the pack's entry ids)` })
        return data.packs.putAndList(r, mark)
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
      delAndList: data.packs.delAndList,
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
        const old = data.secrets.get(id)
        if (!old) throw new InvalidRequest({ message: `no secret ${id}` })
        const type = s.type ?? (s.value !== undefined ? secretType(s.value) : old.type)
        data.secrets.put({ ...old, name: s.name, type, ...(s.value !== undefined && { value: s.value }) })
      },
      del: data.secrets.del,
      /** The one key that leaves: GET /secrets/<id>/value, the owner's reveal or copy. */
      value: (id: SecretId): string | undefined => data.secrets.get(id)?.value,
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
    /** The window's budget for a story, with its cut at the story's head; with none, the install's. */
    budget: (id?: StoryId): WindowView => {
      if (id === undefined) return { budget: budgetOf() }
      if (!exists(id)) throw new NoStory({ id })
      const { tokens, cutAfter } = open(id).session.window()
      return { budget: budgetOf(id), cut: { tokens, ...(cutAfter !== undefined && { cutAfter }) } }
    },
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
    /** The same, brought up to models.dev's first; throws when it cannot be read. */
    pullNames: () => pull(data),
    /** The install's cards (shelf.ts) and the card libraries it knows (depot.ts). */
    cards,
    depots: depots({ data, shelf: cards, fetch, local: localDepot }),
    /** One card by its own link: fetched once, through the same gate as a file, the link kept as its origin. A .zip
     *  link is the card with its files; a text link carries none, so a card naming local files is refused. */
    importLink: async (url: string, { replace = false } = {}) => {
      const at = url.trim()
      const bytes = await readHttpsBytes(at, { fetch, code: "link-unreadable", maxBytes: BUNDLE_UPLOAD_BYTES })
      return cards.installFrom(bytesSource(bytes, at), { via: "link", url: at }, { replace })
    },
    /** Read-only Stage 1 (`narrate`) Prompt Tree preview of one facet (hat, card or story), with zero DB writes or LLM
     *  calls. */
    preview: (raw: unknown): PreviewNarrateResult => {
      const req = readInput(decodePreviewRequest, raw)

      const readCard = (id: CardId): PreparedCard => {
        if (cards.has(id)) return cards.prepared(id)
        if (id === FREE_CHAT_ID) return FREE_CHAT_PREPARED
        throw new PreviewError({ status: 404, message: `no card ${id}`, code: "no-card" })
      }

      const assumed = ({ assumedReads }: Assumed) => ({ ...(assumedReads !== undefined && { assumedReads }) })
      const packNamesOf = (rows: Rows) => (rows.pack ? { [rows.pack.id]: rows.pack.name } : {})

      const at =
        req.facet === "hat"
          ? { facet: "hat" as const }
          : req.facet === "card"
            ? (() => {
                let card: Card | PreparedCard
                let cardId: CardId
                if (req.candidateCard !== undefined) {
                  const { card: checked, diagnostics } = validateCard(req.candidateCard, pureOpt)
                  const errors = diagnostics.filter((d) => d.level === "error")
                  if (!checked || errors.length)
                    throw new PreviewError({
                      status: 400,
                      message:
                        errors.map((d) => `${d.level} ${d.rule} ${d.path}: ${d.message}`).join("\n") ||
                        "invalid candidate card",
                      code: "invalid-candidate",
                    })
                  card = prepareCard(checked, 0, undefined, pureOpt)
                  cardId = req.cardId ?? card.card.id
                } else if (req.cardId !== undefined) {
                  cardId = req.cardId
                  card = readCard(cardId)
                } else
                  throw new PreviewError({ status: 400, message: "a card facet names a cardId or a candidateCard" })
                const { rows } = resolveRows(preparedOf(card).card, cardId)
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
              })()
            : (() => {
                const storyRow = row(req.storyId)
                if (!storyRow) throw new PreviewError({ status: 404, message: `no story ${req.storyId}` })
                const card = readCard(storyRow.card)
                const { log, memo } = open(req.storyId).session
                const nodeId = req.nodeId === undefined ? log.head : req.nodeId
                if (nodeId !== null && !log.nodes.has(nodeId))
                  throw new PreviewError({ status: 404, message: `no node ${nodeId}` })
                const { rows } = resolveRows(card.card, storyRow.card, storyRow)
                return {
                  facet: "story" as const,
                  card,
                  cardId: storyRow.card,
                  rows,
                  packNames: packNamesOf(rows),
                  storyId: req.storyId,
                  memo,
                  nodeId,
                  storyPath: nodeId === null ? [] : Log.chain(log, nodeId),
                  branchHead: log.head,
                  ...assumed(req),
                }
              })()

      const r = activeRouting()
      const pair = r.stages?.narrate ?? r.default
      let entry: ReturnType<typeof routedEntry> | undefined
      let routeError: ConnectionError | undefined
      if (pair) {
        try {
          entry = routedEntry(pair)
          // what a send would refuse (disabled, no endpoint, no key, a bad URL): the entry still says its format and
          // capabilities, and the refusal is a diagnostic
          connection(entry.p, entry.m, secretOf(entry.p.secret))
        } catch (error) {
          if (!(error instanceof ConnectionError)) throw error
          routeError = error
        }
      }
      const envModel = pair ? undefined : env?.("narrate")

      let wornHat: Hat | undefined
      if (req.candidateHat !== undefined) {
        try {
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

      const deliver = wornHat?.deliver ?? "text"
      const meta: PreviewConnectionMeta = entry
        ? (() => {
            const { p, m } = entry
            const format = m.format ?? p.defaultFormat
            const caps = capabilities({ format, capabilities: m.capabilities })
            return {
              format,
              prefill: caps.prefill,
              tools: caps.tools,
              deliver,
              reasoningBack: caps.reasoningBack,
              cache: p.cache,
              contextTokens: m.contextTokens,
              providerId: p.id,
              providerName: p.name,
              modelId: m.id,
              routingSource: r.stages?.narrate ? "stage" : "default",
            }
          })()
        : envModel
          ? {
              format: envModel.format,
              prefill: envModel.prefill,
              tools: envModel.tools ?? true,
              deliver,
              reasoningBack: envModel.reasoningBack ?? false,
              cache: envModel.cache,
              routingSource: "env",
            }
          : { prefill: true, tools: true, deliver, reasoningBack: true, routingSource: "none" }
      const preview = previewNarrate({
        ...at,
        budget: budgetOf(at.facet === "story" ? at.storyId : undefined), // the one the next turn and GET /nodes cut by
        ...(wornHat && { hat: wornHat }),
        connection: wornHat ? { ...meta, hatId: wornHat.id, hatName: wornHat.name } : meta,
        ...(req.input !== undefined && { input: req.input }),
      })
      return routeError
        ? {
            ...preview,
            diagnostics: [
              ...preview.diagnostics,
              { level: "warn", code: "connection_unavailable", message: routeError.message },
            ],
          }
        : preview
    },
    personas: {
      list: data.personas.listMarked,
      put: data.personas.putAndList,
      del: data.personas.del,
      delAndList: data.personas.delAndList,
    },
    themes: { list: data.themes.listMarked, put: data.themes.putAndList, delAndList: data.themes.delAndList },
  }
}
export type Library = ReturnType<typeof library>
