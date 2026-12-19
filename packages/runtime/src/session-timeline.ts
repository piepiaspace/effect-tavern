// The story as its timeline reads it (api.ts `TimelineSnapshot`): each node with what the card's views read of it (its
// state where a view holds it, its facts by source, which guarded views apply), and the story before its first turn.
// One request's assembly decides it, as it does every read of the session (session.ts `scope`).
import type { EmptyStory } from "./api.ts"
import type { Assembly } from "./assembly.ts"
import type { Node } from "./derived.ts"
import { effectiveResidency } from "./frontend/schema.ts"
import type { Turn } from "./journal.ts"
import type * as Log from "./log.ts"
import { nodeCondition, projectNodeMedia } from "./media.ts"
import type { pipelineFor } from "./pipeline/run.ts"
import { sourcesAt, timelineNode, type TimelineNode } from "./projection.ts"

export const timelineOf = (A: Assembly, pipeline: ReturnType<typeof pipelineFor>, log: () => Log.Log<Turn>) => {
  const { card, compiledState, theaters, catalogs, derived } = pipeline
  const views = A.prepared.views
  const toTimeline = (parents: readonly Turn[], n: Node): TimelineNode => {
    let ctx: ReturnType<ReturnType<typeof derived.at>["context"]> | undefined
    const context = () => (ctx ??= derived.at([...parents, n.turn]).context())
    const matches = nodeCondition(n.state, n.events, context)
    const media = projectNodeMedia({
      media: card.media,
      theaters: theaters(),
      catalogs: catalogs(),
      turnTheaters: n.turn.theaters,
      state: n.state,
      events: n.events,
      context,
    })
    const titles = A.packTitles
    const node = timelineNode(n, derived.at(parents).state, compiledState, theaters(), media, (id) =>
      Object.hasOwn(titles, id) ? titles[id] : undefined,
    )
    const applicable = views.filter((v) => !v.when || matches(v.when))
    if (views.length) Object.assign(node, sourcesAt(n, compiledState))
    // a latest view reads the head; a head written pending is its run's, the reader on its parent until it lands
    const { head: tip, nodes } = log()
    const at = tip === null ? undefined : nodes.get(tip)
    const head = n.id === at?.id || (at?.proseStatus === "pending" && n.id === at.parent)
    if (views.some((v) => effectiveResidency(v) !== "latest" || (head && applicable.includes(v)))) {
      node.state = n.state
      if (Object.keys(n.derived).length) node.derived = n.derived
    }
    if (views.some((v) => v.when)) node.applicableViews = applicable.filter((v) => v.when).map((v) => v.id)
    return node
  }
  /** The story before its first turn: each guarded view's `when` judged on the card's starting state, as a node's. */
  const emptyStory = (): EmptyStory => {
    if (!views.length) return {}
    const start = derived.at([])
    const matches = nodeCondition(start.state, [], () => start.context())
    return {
      state: start.state,
      derived: start.derived,
      ...(views.some((v) => v.when) && {
        applicableViews: views.filter((v) => v.when && matches(v.when)).map((v) => v.id),
      }),
    }
  }

  return { toTimeline, emptyStory }
}
