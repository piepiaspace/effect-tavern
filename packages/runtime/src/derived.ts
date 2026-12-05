import type { NodeId } from "./ids.ts"
// Derived (GLOSSARY): the facts code folds along a path, never stored. State and events, each turn's pre / post,
// the gate state (counters and floors), the readable list, the fold boundary and its summary, the Known / Current
// lines, the ledger, the node projection. `derivedFor` binds one assembly; `at(path)` reads them, lazily, per fact. The
// memo tables live in the story's `TurnMemoCore`, keyed by Turn object (a turn is immutable, an amended one is a new
// object) and, for settlement, by mechanics key. session.ts and preview.ts are the callers.
import type { Assembly } from "./assembly.ts"
import { fieldMeta } from "./field-meta.ts"
import type { PlayerCatalogItem } from "./projection.ts"
import {
  catalogEntry,
  resourcesAt,
  fedResources,
  contextLookup,
  freeze,
  residentOn,
  type Resource,
  type DeliverySnapshot,
} from "./context.ts"
import { holds, type Cond, type State as Paths } from "./cond.ts"
import type { Beat, Check, Rpg, State } from "./card.ts"
import {
  epoch,
  boundaryIndex,
  folded,
  factsOf,
  narratorHistory,
  ledger,
  makeSummaries,
  type Policy,
} from "./history.ts"
import { deliveredIn, deliveredOn, textOf as proseOf, type Turn as TurnOf } from "./journal.ts"
import { key, type Disclosure } from "./lore.ts"
import { feedsChronicle, fold, render, type Product, type Catalog } from "./product.ts"
import {
  compileWorldValidators,
  worldEffects,
  type DomainChange,
  evalDerived,
  initialWorld,
  worldValue,
  type World,
  type WorldState,
} from "./world.ts"
import { tokens } from "./tokens.ts"

const title = (ref: string, fields: State, world: Record<string, unknown>): string | undefined => {
  const value =
    fields[ref.replace(/^fields\./, "")] ??
    ref
      .replace(/^world\./, "")
      .split(".")
      .reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], world)
  return value !== "" && (typeof value === "string" || typeof value === "number") ? String(value) : undefined
}

type Turn = TurnOf<Beat>
/** Internal runtime projection. HTTP exposes projection.ts contracts instead of this complete journal view. */
export interface Node {
  id: NodeId
  parent: NodeId | null
  turn: Turn
  state: State
  worldChanges: readonly DomainChange[]
  heading?: string
  events: readonly string[]
  checks: readonly Check[] // this turn's judged beats, in order; what the Record's check track draws
  delivered: readonly DeliverySnapshot[]
  playerCatalog: readonly PlayerCatalogItem[]
}

/** How many leading layers `unlock` holds for at one state: a single Cond is layer 1's, a list is one per layer. */
export const floorAt = (unlock: Cond | readonly Cond[] | undefined, s: Paths) => {
  if (!unlock) return 1
  const cs = Array.isArray(unlock) ? unlock : [unlock]
  let n = 0
  while (n < cs.length && holds(cs[n], s)) n++
  return n
}
// The lock reads its floor off the gate state (`gated` below), never the instant; the window reads the instant.
// session.ts builds its lore with this, so the floor half of the invariant lives here with `gated`.
export const gateOf = (id: string, offer: Cond) => ({
  unlock: (s: Paths) => (s.lore as Record<string, { floor: number }> | undefined)?.[id]?.floor ?? 0,
  offer: (s: Paths, ev: readonly string[]) => holds(offer, s, ev),
})

const makeMechanics = (rpg: Rpg, products: readonly Product[], catalogs: readonly Catalog[]) => {
  // World shapes and initial values are fixed for one set of mechanics; player layers cannot override them. Stable world
  // identities let settlement cache both of its inputs. Amending an ancestor changes the incoming world, so descendants
  // miss even when their scalar fields remain unchanged.
  const world = products.filter((p) => p.role === "world")
  const aggregatesByWorld = new WeakMap<World, ReturnType<typeof evalDerived>>()
  const aggregates = (w: World) => {
    if (!rpg.rules.derived?.length) return {}
    let derived = aggregatesByWorld.get(w)
    if (!derived) {
      derived = evalDerived(rpg.rules.derived, world, w)
      aggregatesByWorld.set(w, derived)
    }
    return { derived }
  }
  const initial = initialWorld(world, catalogs)
  const validators = compileWorldValidators(world, catalogs)
  const open = (s: State, w: World, opening: Turn["opening"], seed?: Turn["passageSeed"]) => {
    const tx = worldEffects(world, catalogs, w, false, validators)
    tx.replay(seed?.changes ?? [])
    const o = rpg.apply(s, opening ?? [], tx.write)
    return { o, tx, fold: (beats: readonly Beat[]) => rpg.fold(o.s, beats, tx.write) }
  }
  // A turn's state: the opening (a greeting's effects), then beats before the prose, then readout answers after it. All
  // code folds over recorded outputs. The player's `adjust` goes last: a correction wins over everything the turn did.
  // `post` is what this turn emitted that no gate of its own could read: a greeting has no gate and a readout is answered
  // after the prose, so both open windows on the next turn.
  const settleFresh = (s: State, t: Turn, w: World) => {
    const { o, tx, fold } = open(s, w, t.opening, t.passageSeed)
    const b = fold(t.beats)
    const pre = { fields: b.s, world: tx.world }
    tx.replay(t.changes)
    const r = rpg.settleReadouts(b.s, t.answers, tx.write)
    const a = rpg.apply(r.s, t.adjust ?? [], tx.write)
    // a static greeting had no gate, so its opening's events wait for the next turn's; a narrated root read them in its own
    const gated = !!(t.input.text || t.input.note || t.input.invoke?.length)
    return {
      s: a.s,
      events: [...o.events, ...b.events, ...r.events, ...a.events],
      checks: b.checks,
      post: [...(gated ? [] : o.events), ...r.events, ...a.events],
      world: tx.world,
      worldChanges: tx.changes,
      pre, // after opening and beats, before readouts and adjustments: what the turn's record saw
    }
  }
  // Memoized per turn on the state it was settled from: a path's states are the same objects every time it is folded
  // (each is the last settle's `s`), so folding a node's path again costs a lookup per turn, not a settle. An amended
  // turn is a new object and misses; so does a turn under it, whose from-state is new.
  const settledFrom = new WeakMap<Turn, { from: State; world: Paths; out: ReturnType<typeof settleFresh> }>()
  const settleTurn = (s: State, t: Turn, w: Paths = {}) => {
    const hit = settledFrom.get(t)
    if (hit?.from === s && hit.world === w) return hit.out
    const out = settleFresh(s, t, w)
    settledFrom.set(t, { from: s, world: w, out })
    return out
  }
  interface GatePrefix {
    readonly prev: GatePrefix | undefined
    readonly settled: ReturnType<typeof settleFresh> | undefined
    readonly floors: readonly number[]
    readonly lastIndex: ReadonlyMap<string, number>
    readonly shown: ReadonlyMap<string, number>
    readonly len: number
  }
  const gateTables = new WeakMap<object, { base: GatePrefix; byTurn: WeakMap<Turn, GatePrefix> }>()
  return { initial, aggregates, open, settleTurn, gateTables }
}
/** The settlement of turns under one set of mechanics (the rules, the world products, the catalogs): pure functions of
 *  their inputs, memoized by Turn object and by world. Every assembly with the same `mechanicsKey` shares one. */
export type MechanicsCache = ReturnType<typeof makeMechanics>

/** What a story keeps across assemblies: the memo tables that read no prompt text. A turn's transcript cost and the fold
 *  summaries are keyed by Turn object (a summary also by its chronicle selection); settlement is shared per mechanics key,
 *  the few most recent kept, so a card edit that leaves rules, world and catalogs alone settles nothing again, and one
 *  that changes them settles under its own key. */
export interface TurnMemoCore {
  readonly costs: WeakMap<Turn, number>
  readonly summaries: ReturnType<typeof makeSummaries<Beat>>
  settledFor(mechanicsKey: string, rpg: Rpg, products: readonly Product[], catalogs: readonly Catalog[]): MechanicsCache
}
const MECHANICS_KEPT = 4
export const makeTurnMemoCore = (): TurnMemoCore => {
  const mechanics = new Map<string, MechanicsCache>() // insertion order is recency
  return {
    costs: new WeakMap(),
    summaries: makeSummaries<Beat>(),
    settledFor: (key, rpg, products, catalogs) => {
      const m = mechanics.get(key) ?? makeMechanics(rpg, products, catalogs)
      mechanics.delete(key)
      mechanics.set(key, m)
      for (const old of mechanics.keys()) {
        if (mechanics.size <= MECHANICS_KEPT) break
        mechanics.delete(old)
      }
      return m
    },
  }
}

/** The facts along a path under one assembly (assembly.ts `Assembly`), over the story's memo core: everything it reads
 *  is the assembly's, so it holds nothing older than the request that made it. */
export const derivedFor = (core: TurnMemoCore, assembly: Assembly, policy: () => Policy) => {
  const { prepared, catalogs, mechanicsKey } = assembly
  const { rpg } = prepared
  const { heading } = prepared.card
  const { products, entries } = assembly.resolved
  const lore = prepared.activeLore // the card's own: the entries with a Cond floor (a pack's entry has none)
  const L = assembly.lore // card lore only: a pack's delivery must not advance a same-named story disclosure
  const { initial, aggregates, open, settleTurn, gateTables } = core.settledFor(mechanicsKey, rpg, products, catalogs)
  const { costs, summaries } = core
  // A turn's cost in the narrator's transcript (input, prose, the lore delivered with it), memoized: a turn is immutable.
  const costIn = (t: Turn) => {
    let c = costs.get(t)
    if (c === undefined)
      costs.set(t, (c = tokens([t.input.text, proseOf(t.reply), ...t.deliveries.map((d) => d.text)].join("\n"))))
    return c
  }
  const sources = () => products.filter(feedsChronicle)
  const known = (path: readonly Turn[], world: World, recall = false) => {
    const chronicles = sources()
    return {
      known: chronicles.length
        ? `Known: ${epoch(path)
            .flatMap((t) => factsOf(t, chronicles))
            .join("; ")}`
        : "",
      current: currentAt(
        products,
        world,
        fold(
          products.filter((p) => p.role !== "world" && !feedsChronicle(p) && p.on && (p.feed || (recall && p.recall))),
          path.map((t) => t.products),
        ),
        recall,
      ),
    }
  }
  type Settled = ReturnType<typeof settleTurn>
  /** Every turn of the path settled, in order: each from the one before, the first from the card's initial state. */
  const settledAlong = (path: readonly Turn[]) => {
    const out: Settled[] = [] // pushed, not spread: a spread per turn made one call O(depth²)
    let world = initial
    for (const t of path) {
      out.push(settleTurn(out.at(-1)?.s ?? rpg.initial, t, world))
      world = out.at(-1)!.world
    }
    return out
  }
  const scope = (fields: State, world: World) => ({
    fields,
    world,
    ...aggregates(world),
    meta: fieldMeta(rpg.rules.fields, fields),
  })
  const observeFloors = (prevFloors: readonly number[], fields: State, world: World): readonly number[] => {
    const snapshot = scope(fields, world)
    let next: number[] | undefined
    for (let i = 0; i < lore.length; i++) {
      const f = floorAt(lore[i].unlock, snapshot)
      if (f > prevFloors[i]) {
        if (!next) next = prevFloors.slice()
        next[i] = f
      }
    }
    return next ?? prevFloors
  }
  const gateTable = () => {
    let table = gateTables.get(lore)
    if (!table) {
      const initScope = scope(rpg.initial, initial)
      const baseFloors = lore.map((e) => floorAt(e.unlock, initScope))
      table = {
        base: {
          prev: undefined,
          settled: undefined,
          floors: baseFloors,
          lastIndex: new Map(),
          shown: new Map(),
          len: 0,
        },
        byTurn: new WeakMap(),
      }
      gateTables.set(lore, table)
    }
    return table
  }
  const gatePrefix = (path: readonly Turn[], along: readonly Settled[]) => {
    const table = gateTable()
    let cur = table.base
    for (let i = 0; i < path.length; i++) {
      const t = path[i]
      const o = along[i]
      const hit = table.byTurn.get(t)
      if (hit && hit.prev === cur && hit.settled === o) {
        cur = hit
        continue
      }
      let floors = observeFloors(cur.floors, o.pre.fields, o.pre.world)
      floors = observeFloors(floors, o.s, o.world)
      const ds = deliveredIn(t)
      let lastIndex = cur.lastIndex
      let shown = cur.shown
      if (ds.length) {
        const nextLast = new Map(cur.lastIndex)
        const nextShown = new Map(cur.shown)
        const turnIdx = cur.len
        for (const d of ds) {
          if (nextLast.get(d.id) !== turnIdx) {
            nextLast.set(d.id, turnIdx)
            nextShown.set(d.id, (nextShown.get(d.id) ?? 0) + 1)
          }
        }
        lastIndex = nextLast
        shown = nextShown
      }
      cur = { prev: cur, settled: o, floors, lastIndex, shown, len: cur.len + 1 }
      table.byTurn.set(t, cur)
    }
    return cur
  }
  /** The state the lore gate reads: the card state (the path's end, or `s` when the turn has settled past it) plus,
   *  under `lore.<id>`, each entry's derived counters (since / shown, for `offer`; `extra` is this turn's deliveries,
   *  counted as shown now) and its floor: the deepest layer `unlock` has held for at ANY state along the path. The
   *  floor is monotone because knowledge is: what the fiction made available does not become unavailable again. A
   *  told layer already stayed (lore.ts keeps the deepest delivered); this keeps an untold one too. A card field named
   *  `lore` would collide, so none may be. */
  const gated = (
    path: readonly Turn[],
    extra: readonly Disclosure[] = [],
    s?: State,
    atWorld?: World,
    preSettled?: readonly Settled[],
  ): WorldState & Paths => {
    const along = preSettled ?? settledAlong(path)
    const lastSettled = along.at(-1)
    const baseFields = lastSettled?.s ?? rpg.initial
    const baseWorld = lastSettled?.world ?? initial
    const at = s ?? baseFields
    const world = atWorld ?? baseWorld
    const atScope = scope(at, world)
    if (!lore.length) return { ...atScope, lore: {} }
    const prefix = gatePrefix(path, along)
    const extraObserve = at !== baseFields || world !== baseWorld
    const extraIds = extra.length ? new Set(extra.map((d) => d.id)) : undefined
    const loreState: Record<string, { since: number; shown: number; floor: number }> = {}
    for (let i = 0; i < lore.length; i++) {
      const e = lore[i]
      const baseFloor = prefix.floors[i]
      const floor = extraObserve ? Math.max(baseFloor, floorAt(e.unlock, atScope)) : baseFloor
      const val = extraIds?.has(e.id)
        ? { since: 0, shown: (prefix.shown.get(e.id) ?? 0) + 1, floor }
        : (() => {
            const lastIdx = prefix.lastIndex.get(e.id)
            return {
              since: lastIdx !== undefined ? path.length - lastIdx : Infinity,
              shown: prefix.shown.get(e.id) ?? 0,
              floor,
            }
          })()
      if (e.id === "__proto__")
        Object.defineProperty(loreState, e.id, { value: val, enumerable: true, configurable: true, writable: true })
      else loreState[e.id] = val
    }
    return { ...atScope, lore: loreState }
  }

  /** Only unlocked text becomes a resource. Memory identities come from committed entities,
   * never the turn where a field happened to change. */
  const resourcesOn = (
    path: readonly Turn[],
    at?: State,
    world?: World,
    preSettled?: readonly Settled[],
  ): Resource[] => {
    const s = gated(path, [], at, world, preSettled)
    const I = L
    const seen = deliveredOn(path)
    return resourcesAt({
      lore: I,
      state: s,
      seen,
      packs: entries,
      products,
      chronicle: fold(
        products.filter((p) => p.on && p.recall !== undefined && p.role !== "world"),
        path.map((t) => t.products),
      ),
    })
  }

  const resident = (path: readonly Turn[], start: number, rs: readonly Resource[] = resourcesOn(path)) => {
    // Live fixed entries already have a place in the request. Only recalled resources carry a snapshot forward.
    const recalled = new Set(rs.filter((r) => !r.position).map((r) => r.resourceId))
    return residentOn(path, start).filter((s) => recalled.has(s.resourceId))
  }
  const currentResources = (rs: readonly Resource[]) => fedResources(rs, products)
  const playerCatalog = (rs: readonly Resource[]) => rs.filter((r) => r.access.player).map(catalogEntry)
  // One delivery per layer per turn: a sibling's base.read already holds the invoked and window's lower layers.
  const once = (ds: readonly Disclosure[]) => [...new Map(ds.map((d) => [key(d), d])).values()]

  /** The facts at the end of `path`, each computed when read. */
  const at = (path: readonly Turn[]) => {
    const readWindow = () => {
      const boundary = boundaryIndex(path)
      const turns = path.slice(boundary)
      const start = folded(turns, costIn, policy())
      const chronicles = sources()
      return {
        start,
        absolute: boundary + start,
        chronicles,
        summary: summaries.compress(turns, turns.length - start, chronicles),
      }
    }
    let window: ReturnType<typeof readWindow> | undefined
    const retained = () => (window ??= readWindow())
    let all: ReturnType<typeof settledAlong> | undefined // walked once per handle: a node() reads four facts off it
    const along = () => (all ??= settledAlong(path))
    let pathResources: Resource[] | undefined
    const ownResources = () => (pathResources ??= resourcesOn(path, undefined, undefined, along()))
    const last = () =>
      along().at(-1) ?? {
        s: rpg.initial,
        events: [],
        checks: [],
        post: [],
        pre: { fields: rpg.initial, world: initial },
        world: initial,
        worldChanges: [],
      }
    const text = (d: Disclosure) => L.text(d)
    return {
      get state(): State {
        return last().s
      },
      get events(): readonly string[] {
        return last().events
      },
      get checks(): readonly Check[] {
        return last().checks
      },
      get pre() {
        return last().pre
      },
      /** What the last turn emitted after its own gate: the next turn's gate reads it as well as its own events. */
      get post(): readonly string[] {
        return last().post
      },
      open: (opening: Turn["opening"], seed?: Turn["passageSeed"]) => open(last().s, last().world, opening, seed),
      context: (fields: State = last().s, world?: World) => gated(path, [], fields, world, along()),
      gated: (extra?: readonly Disclosure[], s?: State) => gated(path, extra, s, undefined, along()),
      resources: (fields?: State, world?: World) =>
        fields === undefined && world === undefined ? ownResources() : resourcesOn(path, fields, world, along()),
      resident: () => resident(path, retained().absolute, ownResources()),
      currentResources: () => currentResources(ownResources()).map((r) => freeze(r)),
      playerCatalog: () => playerCatalog(ownResources()),
      /** What a lookup under this path reads from (context.ts `contextLookup`), outside a turn. */
      lookup: () => {
        const rs = ownResources()
        return contextLookup(rs, [...resident(path, retained().absolute, rs), ...currentResources(rs)])
      },
      /** How many leading turns the fold covers. */
      fold: () => retained().start,
      summary: () => retained().summary,
      history: () => narratorHistory(path, retained().summary, retained().start),
      ledger: () => {
        const settled = along()
        const eventsByTurn = new Map<Turn, readonly string[]>()
        for (let i = 0; i < path.length; i++) eventsByTurn.set(path[i], settled[i].events)
        return ledger(path, (t) => eventsByTurn.get(t)!, retained().summary, retained().start, retained().chronicles)
      },
      known: (recall = false, world = last().world) => known(path, world, recall),
      text,
      /** A candidate turn settled on top of the path (setField's adjusted node, demand's `pre`). */
      settle: (t: Turn) => settleTurn(last().s, t, last().world),
      /** The node projection of the path's last turn. */
      node: (withCatalog = true): Node => {
        const t = path.at(-1)!
        const settled = last()
        return {
          id: t.id,
          parent: t.parent,
          turn: t,
          worldChanges: settled.worldChanges,
          state: settled.s, // the fold to t's end
          ...(heading ? { heading: title(heading, settled.s, settled.world) } : {}),
          events: settled.events,
          checks: settled.checks,
          delivered: t.deliveries,
          playerCatalog: withCatalog ? playerCatalog(ownResources()) : [],
        }
      },
      /** The gate of the turn being made on this path: its settled state and beat events, what it read before the gate
       *  (lookup and player auto invocations). The window reads the turn's events
       *  plus what the turn before emitted after its own gate (readout events; a greeting's opening events): without
       *  that carry a readout-only card never opened a window at all (found by the yandao card: no beat events). */
      gate: ({
        state,
        events,
        before: given,
        world,
      }: {
        state: State
        world?: World
        events: readonly string[]
        before: readonly Disclosure[]
      }) => {
        const before = once(given)
        const g1 = gated(path, before, state, world, along())
        const ds1 = deliveredOn(path, before)
        const I = L
        const offered = I.offers(g1, ds1, [...events, ...last().post]).map(({ id, layer }) => ({ id, layer }))
        // Story knowledge and request residency are separate. Previously disclosed lower layers do not
        // count as a new reveal; the caller freezes the full offered context and reuses it on a reword.
        const disclosures = once([...before, ...offered.flatMap((d) => I.read(g1, ds1, ds1, d.id) ?? [])])
        const open: Disclosure[] = offered
        return { offered, disclosures, open, context: g1 }
      },
    }
  }
  return { at, settleTurn }
}
export type Derived = ReturnType<typeof derivedFor>

/** `makeTurnMemoCore` and `derivedFor` over the assembly read per `at`: the standalone form, for a caller with no
 *  session. */
export const makeDerived = (assembly: () => Assembly, policy: () => Policy) => {
  const core = makeTurnMemoCore()
  return { at: (path: readonly Turn[]) => derivedFor(core, assembly(), policy).at(path) }
}

/** Current world and chronicle facts, with the same feed/recall selection for play and empty-history preview. */
export const currentAt = (
  products: readonly Product[],
  world: World,
  chronicle: Record<string, unknown> = {},
  recall = false,
): string | undefined => {
  const feed = products.filter((p) => (p.feed || (recall && p.recall)) && p.on)
  const values = {
    ...chronicle,
    ...Object.fromEntries(feed.filter((p) => p.role === "world").map((p) => [p.id, worldValue(p, world[p.id])])),
  }
  const rest = feed.filter(
    (p) => !feedsChronicle(p) && values[p.id] !== undefined && render(p.shape, values[p.id]) !== "",
  )
  return rest.length ? `Current: ${rest.map((p) => `${p.id}=${render(p.shape, values[p.id])}`).join(" | ")}` : undefined
}
