import type { Schema } from "effect"
import type { Assembly } from "./assembly.ts"
import { holds, type Cond, type State as Paths } from "./cond.ts"
import { makeNoteFold } from "./context-engine/notes.ts"
import {
  catalogEntry,
  contextLookup,
  residentOn,
  resourcesAt,
  type DeliverySnapshot,
  type Resource,
} from "./context.ts"
import type { NodeId } from "./ids.ts"
import { deliveredIn, deliveredOn, type Turn } from "./journal.ts"
import { key, type Disclosure } from "./lore.ts"
import {
  epoch,
  narratorMessages,
  projectModelTranscript,
  resolveDeterministicWindow,
  type PlayerCatalogItem,
} from "./projection.ts"
import { fieldMeta, getAtPointer, type CompiledState } from "./state.ts"
import type { CompiledLogic } from "./state-check.ts"
import { projectedStorybook, settlePureDiverts, startKnots, type KnotId } from "./storybook.ts"
import { standingTokens, type WindowSource } from "./window-cost.ts"
import { foldOthers } from "./state-authority.ts"
import { foldTurn, type Dropped, type Sources, type TurnFold } from "./turn-fold.ts"

const title = (ref: string, state: Schema.Json): string | undefined => {
  const value = getAtPointer(state, ref)
  return value !== "" && (typeof value === "string" || typeof value === "number") ? String(value) : undefined
}

/** Internal runtime projection. HTTP exposes projection.ts contracts instead of this complete journal view. */
export interface Node {
  id: NodeId
  parent: NodeId | null
  turn: Turn
  state: Schema.Json
  derived: Readonly<Record<string, Schema.Json>>
  heading?: string
  events: readonly string[]
  delivered: readonly DeliverySnapshot[]
  playerCatalog: readonly PlayerCatalogItem[]
  /** The node's sources whose patches no longer fit (`foldIn`); absent when all landed. */
  dropped?: readonly Dropped[]
}

const folds = new WeakMap<CompiledState, (prev: Schema.Json, t: Sources) => TurnFold>()
/** A node's fold under the state's shape: every folded state is one the shape admits, as each was when its write was
 *  checked, and a write by anyone but card.logic lands completed on the state it lands on now (state-authority.ts
 *  `foldOthers`). Each source is judged as a step: one whose patch, landed whole, would leave a state that fits one that
 *  does not (a fact before it changed: a record rerun switched the union branch it adds into) lands nothing, though a
 *  later source would fit again; the reason stays beside it for the Inspector (projection.ts `SourceView.dropped`), and
 *  the source stays stored, landing again once it fits. A state that already does not fit (the card's shape changed
 *  under the story) is not judged. Every reader folds here: the turns' settlements, a turn's open state and a Code Mode
 *  host's replay alike (context-engine/host.ts). */
export const foldIn = (compiled: CompiledState): ((prev: Schema.Json, t: Sources) => TurnFold) => {
  const hit = folds.get(compiled)
  if (hit) return hit
  const judged = new WeakMap<object, string | null>()
  const misfit = (state: Schema.Json): string | undefined => {
    const key = state !== null && typeof state === "object" ? state : undefined
    const known = key && judged.get(key)
    if (known !== undefined) return known ?? undefined
    let reason: string | null = null
    try {
      compiled.validate(state)
    } catch (cause) {
      reason = cause instanceof Error ? cause.message : String(cause)
    }
    if (key) judged.set(key, reason)
    return reason ?? undefined
  }
  const rules = { refuse: misfit, others: foldOthers(compiled) }
  const fold = (prev: Schema.Json, t: Sources): TurnFold => foldTurn(prev, t, rules)
  folds.set(compiled, fold)
  return fold
}

/** How many leading layers `unlock` holds for at one state: a single Cond is layer 1's, a list is one per layer. */
export const floorAt = (unlock: Cond | readonly Cond[] | undefined, s: Paths) => {
  if (!unlock) return 1
  const cs = Array.isArray(unlock) ? unlock : [unlock]
  let n = 0
  while (n < cs.length && holds(cs[n], s)) n++
  return n
}

export const gateOf = (id: string, offer: Cond) => ({
  unlock: (s: Paths) => (s.lore as Record<string, { floor: number }> | undefined)?.[id]?.floor ?? 0,
  offer: (s: Paths, ev: readonly string[]) => holds(offer, s, ev),
})

interface GatePrefix {
  readonly prev: GatePrefix | undefined
  readonly settled: TurnFold | undefined
  readonly floors: readonly number[]
  readonly lastIndex: ReadonlyMap<string, number>
  readonly shown: ReadonlyMap<string, number>
  readonly len: number
}

interface KnotPrefix {
  readonly prev: KnotPrefix | undefined
  readonly settled: TurnFold | undefined
  readonly gate: GatePrefix | undefined
  readonly ids: readonly KnotId[]
}

const makeMechanics = (compiled: CompiledState, logic?: CompiledLogic) => {
  const derivedCache = new WeakMap<object, Readonly<Record<string, Schema.Json>>>()
  const deriveOf = (state: Schema.Json): Readonly<Record<string, Schema.Json>> => {
    if (!logic?.hasDerive) return {}
    if (state && typeof state === "object") {
      let hit = derivedCache.get(state)
      if (!hit) {
        hit = logic.derive(state)
        derivedCache.set(state, hit)
      }
      return hit
    }
    return logic.derive(state)
  }

  // the node's facts by source, in the order they happened, under the state's shape
  const settleFresh = foldIn(compiled)

  const settledFrom = new WeakMap<Sources, { from: Schema.Json; out: ReturnType<typeof settleFresh> }>()
  const settleTurn = (prev: Schema.Json, t: Sources) => {
    const hit = settledFrom.get(t)
    if (hit?.from === prev) return hit.out
    const out = settleFresh(prev, t)
    settledFrom.set(t, { from: prev, out })
    return out
  }

  const gateTables = new WeakMap<object, { base: GatePrefix; byTurn: WeakMap<Turn, GatePrefix> }>()
  const knotTables = new WeakMap<
    object,
    { valid: ReadonlySet<KnotId>; start: readonly KnotId[]; base: KnotPrefix; byTurn: WeakMap<Turn, KnotPrefix> }
  >()
  return { deriveOf, settleTurn, gateTables, knotTables }
}

export type MechanicsCache = ReturnType<typeof makeMechanics>

export interface TurnMemoCore {
  readonly notes: ReturnType<typeof makeNoteFold>
  settledFor(mechanicsKey: string, compiled: CompiledState, logic?: CompiledLogic): MechanicsCache
}

const MECHANICS_KEPT = 4
export const makeTurnMemoCore = (): TurnMemoCore => {
  const mechanics = new Map<string, MechanicsCache>()
  return {
    notes: makeNoteFold(),
    settledFor: (key, compiled, logic) => {
      const m = mechanics.get(key) ?? makeMechanics(compiled, logic)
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

export const derivedFor = (core: TurnMemoCore, assembly: Assembly, source: WindowSource) => {
  const { prepared, mechanicsKey } = assembly
  const { state: compiled, logic } = prepared
  const { heading, over } = prepared.card
  const { entries } = assembly.resolved
  const lore = prepared.activeLore
  const L = assembly.lore
  const { deriveOf, settleTurn, gateTables, knotTables } = core.settledFor(mechanicsKey, compiled, logic)

  /** The model transcript's window here (projection.ts), cut to the budget over what the request carries beside the
   *  history (`nonHistory`, never counted below the path's standing cost, so a second reading only tightens it), with
   *  where it starts on the path: `folded` nodes of the epoch fall before it, `absolute` is its first node's index. */
  const windowOn = (path: readonly Turn[], standing: number, nonHistory = standing) => {
    const turns = epoch(path)
    const carried = Math.max(standing, nonHistory)
    const budget = source.budget(carried)
    const w = resolveDeterministicWindow(projectModelTranscript(path), budget)
    const folded = w.cutAfter === undefined ? 0 : turns.findIndex((t) => t.id === w.cutAfter) + 1
    return { ...w, budget, folded, absolute: path.length - turns.length + folded, nonHistory: carried }
  }

  type Settled = ReturnType<typeof settleTurn>
  const settledAlong = (path: readonly Turn[]) => {
    const out: Settled[] = []
    let prev = compiled.initial
    for (const t of path) {
      const res = settleTurn(prev, t)
      out.push(res)
      prev = res.state
    }
    return out
  }

  const scope = (state: Schema.Json): Paths => ({
    state,
    derived: deriveOf(state),
    meta: fieldMeta(compiled, state),
  })

  const observeFloors = (prevFloors: readonly number[], state: Schema.Json): readonly number[] => {
    const snapshot = scope(state)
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
      const initScope = scope(compiled.initial)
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

  const stepGate = (table: ReturnType<typeof gateTable>, cur: GatePrefix, t: Turn, o: Settled): GatePrefix => {
    const hit = table.byTurn.get(t)
    if (hit && hit.prev === cur && hit.settled === o) return hit
    let floors = observeFloors(cur.floors, o.pre)
    if (o.state !== o.pre) floors = observeFloors(floors, o.state)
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
    const next: GatePrefix = { prev: cur, settled: o, floors, lastIndex, shown, len: cur.len + 1 }
    table.byTurn.set(t, next)
    return next
  }

  const gatePrefix = (path: readonly Turn[], along: readonly Settled[]) => {
    const table = gateTable()
    let cur = table.base
    for (let i = 0; i < path.length; i++) cur = stepGate(table, cur, path[i], along[i])
    return cur
  }

  const gatedFrom = (
    prefix: GatePrefix,
    state: Schema.Json,
    baseState: Schema.Json,
    extra: readonly Disclosure[] = [],
  ): Paths => {
    const atScope = scope(state)
    if (!lore.length) return { ...atScope, lore: {} }
    const extraObserve = state !== baseState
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
              since: lastIdx !== undefined ? prefix.len - lastIdx : Infinity,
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

  const gated = (
    path: readonly Turn[],
    extra: readonly Disclosure[] = [],
    atState?: Schema.Json,
    preSettled?: readonly Settled[],
  ): Paths => {
    const along = preSettled ?? settledAlong(path)
    const lastSettled = along.at(-1)
    const baseState = lastSettled?.state ?? compiled.initial
    const state = atState ?? baseState
    if (!lore.length) return { ...scope(state), lore: {} }
    return gatedFrom(gatePrefix(path, along), state, baseState, extra)
  }

  const knotTable = (book: NonNullable<typeof prepared.card.storybook>) => {
    let table = knotTables.get(book)
    if (!table) {
      const start = startKnots(book)
      table = {
        valid: new Set(book.knots.map((k) => k.id)),
        start,
        base: { prev: undefined, settled: undefined, gate: undefined, ids: start },
        byTurn: new WeakMap(),
      }
      knotTables.set(book, table)
    }
    return table
  }

  const knotPrefix = (
    book: NonNullable<typeof prepared.card.storybook>,
    path: readonly Turn[],
    along: readonly Settled[],
  ): readonly KnotId[] => {
    const gTable = lore.length ? gateTable() : undefined
    const kTable = knotTable(book)
    let curGate = gTable?.base
    let curKnot = kTable.base
    for (let i = 0; i < path.length; i++) {
      const t = path[i]
      const o = along[i]
      if (gTable) curGate = stepGate(gTable, curGate!, t, o)
      const hit = kTable.byTurn.get(t)
      if (hit && hit.prev === curKnot && hit.settled === o && hit.gate === curGate) {
        curKnot = hit
        continue
      }
      let ids = curKnot.ids
      if (t.activeKnots !== undefined) {
        const kept = t.activeKnots.filter((id) => kTable.valid.has(id))
        ids = kept.length ? kept : kTable.start
      }
      const sc = curGate ? gatedFrom(curGate, o.state, o.state) : { ...scope(o.state), lore: {} }
      ids = settlePureDiverts(book, ids, sc, o.events)
      curKnot = { prev: curKnot, settled: o, gate: curGate, ids }
      kTable.byTurn.set(t, curKnot)
    }
    return curKnot.ids
  }

  const nodeFrom = (
    t: Turn,
    settled: Pick<TurnFold, "state" | "events" | "dropped">,
    playerCatalogItems: readonly PlayerCatalogItem[] = [],
    visibleOf: (s: Schema.Json) => Schema.Json = compiled.visibleState,
  ): Node => ({
    id: t.id,
    parent: t.parent,
    turn: t,
    state: settled.state,
    derived: deriveOf(settled.state),
    ...(heading ? { heading: title(heading, visibleOf(settled.state)) } : {}),
    events: settled.events,
    delivered: t.deliveries,
    ...(settled.dropped && { dropped: settled.dropped }),
    playerCatalog: playerCatalogItems,
  })

  const resourcesOn = (path: readonly Turn[], atState?: Schema.Json, preSettled?: readonly Settled[]): Resource[] => {
    const s = gated(path, [], atState, preSettled)
    const seen = deliveredOn(path)
    return resourcesAt({ lore: L, state: s, seen, packs: entries })
  }

  const resident = (path: readonly Turn[], start: number, rs: readonly Resource[] = resourcesOn(path)) => {
    const recalled = new Set(rs.filter((r) => !r.position).map((r) => r.resourceId))
    return residentOn(path, start).filter((s) => recalled.has(s.resourceId))
  }

  const playerCatalog = (rs: readonly Resource[]) => rs.filter((r) => r.access.player).map(catalogEntry)
  const once = (ds: readonly Disclosure[]) => [...new Map(ds.map((d) => [key(d), d])).values()]

  const at = (path: readonly Turn[]) => {
    let all: ReturnType<typeof settledAlong> | undefined
    const along = () => (all ??= settledAlong(path))
    let pathResources: Resource[] | undefined
    const ownResources = () => (pathResources ??= resourcesOn(path, undefined, along()))
    const last = () =>
      along().at(-1) ?? {
        state: compiled.initial,
        pre: compiled.initial,
        events: [] as readonly string[],
        post: [] as readonly string[],
      }
    /** Active storybook knot ids folded per-turn along `path`: semantic `cue` landings persist in `Turn.activeKnots`,
     *  while deterministic `when` diverts settle to fixpoint at each turn's state/events in 0ms. */
    const activeKnots = (openState?: Schema.Json, gateEvents?: readonly string[]) => {
      const book = prepared.card.storybook
      if (!book) return []
      const settled = along()
      if (!path.length) {
        const sc = gated(path, [], openState ?? compiled.initial, settled)
        return settlePureDiverts(book, knotTable(book).start, sc, gateEvents ?? [])
      }
      const ids = knotPrefix(book, path, settled)
      if (openState !== undefined || gateEvents !== undefined) {
        const sc = gated(path, [], openState ?? last().state, settled)
        return settlePureDiverts(book, ids, sc, gateEvents ?? last().events)
      }
      return ids
    }
    let standing: number | undefined
    /** What every request here carries whatever its turn looks up (window-cost.ts): the window's first reading. */
    const standingCost = () =>
      (standing ??= standingTokens(assembly, source.hat(), {
        told: resident(path, path.length, ownResources()),
        stateText: compiled.newsStateText(last().state),
        storybook: projectedStorybook(
          prepared.card.storybook,
          activeKnots(),
          gated(path, [], last().state, along()),
          last().events,
          assembly.resolved.names,
        ),
      }))
    let window: ReturnType<typeof windowOn> | undefined
    const retained = () => (window ??= windowOn(path, standingCost()))
    const windowAt = (nonHistory?: number) =>
      nonHistory === undefined ? retained() : windowOn(path, standingCost(), nonHistory)
    return {
      get state(): Schema.Json {
        return last().state
      },
      get derived(): Readonly<Record<string, Schema.Json>> {
        return deriveOf(last().state)
      },
      get events(): readonly string[] {
        return last().events
      },
      get pre(): Schema.Json {
        return last().pre
      },
      get post(): readonly string[] {
        return last().post
      },
      isOver: (state: Schema.Json = last().state, events: readonly string[] = last().events) =>
        over ? holds(over, gated(path, [], state, along()), events) : false,
      context: (state: Schema.Json = last().state) => gated(path, [], state, along()),
      gated: (extra?: readonly Disclosure[], s?: Schema.Json) => gated(path, extra, s, along()),
      resources: (state?: Schema.Json) => (state === undefined ? ownResources() : resourcesOn(path, state, along())),
      resident: (afterBoundary = false) =>
        resident(path, afterBoundary ? path.length : retained().absolute, ownResources()),
      playerCatalog: () => playerCatalog(ownResources()),
      lookup: () => {
        const rs = ownResources()
        return contextLookup(rs, resident(path, retained().absolute, rs))
      },
      /** The window the next turn here reads: over the standing cost before its lookup, over a request's whole cost
       *  beside its history once it is assembled (`nonHistory`), which only ever cuts more. */
      window: windowAt,
      /** The narrator's transcript: the window as messages. */
      history: (nonHistory?: number) => narratorMessages(windowAt(nonHistory).entries),
      /** The notes in force here, by key, in the order they were last written. */
      notes: () => core.notes(path),
      activeKnots,
      settle: (t: Sources) => settleTurn(last().state, t),
      node: (withCatalog = true): Node =>
        nodeFrom(path.at(-1)!, last(), withCatalog ? playerCatalog(ownResources()) : []),
      gate: ({
        state,
        events,
        before: given,
      }: {
        state: Schema.Json
        events: readonly string[]
        before: readonly Disclosure[]
      }) => {
        const before = once(given)
        const g1 = gated(path, before, state, along())
        const ds1 = deliveredOn(path, before)
        const offered = L.offers(g1, ds1, [...events, ...last().post]).map(({ id, layer }) => ({ id, layer }))
        const disclosures = once([...before, ...offered.flatMap((d) => L.read(g1, ds1, ds1, d.id) ?? []), ...offered])
        return { offered, disclosures, context: g1 }
      },
    }
  }
  const gateWalker = () => {
    const table = gateTable()
    return {
      base: table.base,
      step: (cur: GatePrefix, t: Turn, o: Settled) => stepGate(table, cur, t, o),
      context: (prefix: GatePrefix, state: Schema.Json) => gatedFrom(prefix, state, state),
    }
  }
  return { at, settleTurn, deriveOf, nodeFrom, gateWalker }
}
export type Derived = ReturnType<typeof derivedFor>

export const makeDerived = (assembly: () => Assembly, source: WindowSource) => {
  const core = makeTurnMemoCore()
  return { at: (path: readonly Turn[]) => derivedFor(core, assembly(), source).at(path) }
}
