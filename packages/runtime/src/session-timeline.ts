// The story as its timeline reads it (api.ts `TimelineSnapshot`): each node with what the card's views read of it (its
// state where a view holds it, its facts by source, which guarded views apply), and the story before its first turn.
// One request's assembly decides it, as it does every read of the session (session.ts `scope`).
import type { Schema } from "effect"
import type { EmptyStory } from "./api.ts"
import type { Assembly } from "./assembly.ts"
import type { Derived, Node } from "./derived.ts"
import { effectiveResidency } from "./frontend/schema.ts"
import type { NodeId } from "./ids.ts"
import type { Turn } from "./journal.ts"
import type * as Log from "./log.ts"
import { nodeCondition, projectNodeMedia } from "./media.ts"
import { sourcesAt, timelineNode, type TimelineNode } from "./projection.ts"
import type { TurnFold } from "./turn-fold.ts"

export const timelineOf = (
  A: Assembly,
  derived: Derived,
  log: () => Log.Log<Turn>,
  _chain: (id: NodeId | null) => readonly Turn[],
) => {
  const card = A.prepared.card
  const compiledState = A.prepared.state
  const theaters = A.resolved.theaters
  const catalogs = A.catalogs
  const views = A.prepared.views
  const titles = A.packTitles
  const packTitle = (id: string) => (Object.hasOwn(titles, id) ? titles[id] : undefined)
  const hasViews = views.length > 0
  const hasGuardedViews = views.some((v) => v.when)
  const hasNonLatestView = views.some((v) => effectiveResidency(v) !== "latest")

  /** Shared per-pass topological/memoized projector: folds state, caches `visibleState`, and advances gate prefixes
   *  lazily in O(1) per node so timeline and batch invalidation never re-walk ancestor chains. */
  const projector = () => {
    const { head: tip, nodes } = log()
    const at = tip === null ? undefined : nodes.get(tip)
    const folds = new Map<NodeId, TurnFold>()
    const visibleCache = new Map<Schema.Json, Schema.Json>()
    const visible = (s: Schema.Json): Schema.Json => {
      let hit = visibleCache.get(s)
      if (hit === undefined) {
        hit = compiledState.visibleState(s)
        visibleCache.set(s, hit)
      }
      return hit
    }
    type Gate = ReturnType<Derived["gateWalker"]>
    let gw: Gate | undefined
    const gates = new Map<NodeId, Gate["base"]>()

    const ancestors = (id: NodeId, has: (x: NodeId) => boolean, first?: Turn): Turn[] => {
      const missing: Turn[] = []
      let cur: NodeId | null = id
      while (cur !== null && !has(cur)) {
        const t: Turn | undefined = cur === id && first ? first : nodes.get(cur)
        if (!t) break
        missing.push(t)
        cur = t.parent
      }
      missing.reverse()
      return missing
    }

    const foldOf = (id: NodeId, first?: Turn): TurnFold => {
      for (const t of ancestors(id, (x) => folds.has(x), first)) {
        const before = t.parent === null ? compiledState.initial : folds.get(t.parent)!.state
        folds.set(t.id, derived.settleTurn(before, t))
      }
      return folds.get(id)!
    }

    const gateOf = (id: NodeId, first?: Turn): Gate["base"] => {
      const walker = (gw ??= derived.gateWalker())
      for (const t of ancestors(id, (x) => gates.has(x), first)) {
        const prev = t.parent === null ? walker.base : gates.get(t.parent)!
        gates.set(t.id, walker.step(prev, t, foldOf(t.id, t)))
      }
      return gates.get(id)!
    }

    const project = (t: Turn, known?: Node): TimelineNode => {
      const before = t.parent === null ? compiledState.initial : foldOf(t.parent).state
      const n = known ?? derived.nodeFrom(t, foldOf(t.id, t), [], visible)
      let ctx: ReturnType<Gate["context"]> | undefined
      const context = () => (ctx ??= (gw ??= derived.gateWalker()).context(gateOf(t.id, t), n.state))
      const matches = nodeCondition(n.state, n.events, context)
      const media = projectNodeMedia({
        media: card.media,
        theaters,
        catalogs,
        turnTheaters: n.turn.theaters,
        state: n.state,
        events: n.events,
        context,
      })
      const node = timelineNode(n, before, compiledState, theaters, media, packTitle, visible)
      const applicable = hasViews ? views.filter((v) => !v.when || matches(v.when)) : []
      if (hasViews) Object.assign(node, sourcesAt(n, compiledState))
      // a latest view reads the head; a head written pending is its run's, the reader on its parent until it lands
      const head = n.id === at?.id || (at?.proseStatus === "pending" && n.id === at.parent)
      if (hasNonLatestView || (head && applicable.some((v) => effectiveResidency(v) === "latest"))) {
        node.state = n.state
        if (Object.keys(n.derived).length) node.derived = n.derived
      }
      if (hasGuardedViews) node.applicableViews = applicable.filter((v) => v.when).map((v) => v.id)
      return node
    }

    return { nodes, project }
  }

  const toTimeline = (_parents: readonly Turn[], n: Node): TimelineNode => projector().project(n.turn, n)

  /** Single-pass topological O(N) projection of every node in the log. */
  const timelineNodes = (): TimelineNode[] => {
    const p = projector()
    const turns = [...p.nodes.values()]
    let sorted = true
    for (let i = 1; i < turns.length; i++) {
      if (turns[i].id < turns[i - 1].id) {
        sorted = false
        break
      }
    }
    if (!sorted) turns.sort((a, b) => a.id - b.id)
    return turns.map((t) => p.project(t))
  }

  /** Batch projection for a change event: projects `node` and all `invalidated` nodes under one assembly and cache. */
  const projectChange = (
    node?: Node,
    invalidated?: readonly NodeId[],
  ): { node?: TimelineNode; updated?: TimelineNode[] } => {
    if (!node && !invalidated?.length) return {}
    const p = projector()
    return {
      ...(node && { node: p.project(node.turn, node) }),
      ...(invalidated?.length && { updated: invalidated.map((id) => p.project(p.nodes.get(id)!)) }),
    }
  }

  /** The story before its first turn: each guarded view's `when` judged on the card's starting state, as a node's. */
  const emptyStory = (): EmptyStory => {
    if (!hasViews) return {}
    const start = derived.at([])
    const matches = nodeCondition(start.state, [], () => start.context())
    return {
      state: start.state,
      derived: start.derived,
      ...(hasGuardedViews && {
        applicableViews: views.filter((v) => v.when && matches(v.when)).map((v) => v.id),
      }),
    }
  }

  return { toTimeline, timelineNodes, projectChange, emptyStory }
}
