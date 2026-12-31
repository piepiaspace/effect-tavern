// Reader stream projection with WeakMap wrapper caching so unchanged TimelineNode references keep strict === identity.
import type { TimelineNode } from "./projection.ts"

/** What a reader lists for a node: a turn as itself, prose or the prose it is still owed; a step whose plan wrote no
 *  prose as one compact line, its told lines when its creator wrote any, else its events. */
export type ReaderItem<N> =
  | { readonly kind: "turn"; readonly node: N }
  | { readonly kind: "step"; readonly node: N; readonly told: readonly string[]; readonly events: readonly string[] }

const emptyStrings: readonly string[] = []
const readerItemCache = new WeakMap<object, ReaderItem<unknown>>()

export const projectReaderStream = <N extends Pick<TimelineNode, "prose" | "proseStatus" | "told" | "events">>(
  nodes: readonly N[],
): ReaderItem<N>[] =>
  nodes.map((node) => {
    const isStep = node.proseStatus === "omitted" && !node.prose.trim()
    const cached = readerItemCache.get(node) as ReaderItem<N> | undefined
    if (isStep) {
      const told = node.told ?? emptyStrings
      const events = node.told?.length ? emptyStrings : (node.events ?? emptyStrings)
      if (cached?.kind === "step" && cached.told === told && cached.events === events) return cached
      const item: ReaderItem<N> = { kind: "step", node, told, events }
      readerItemCache.set(node, item)
      return item
    }
    if (cached?.kind === "turn") return cached
    const item: ReaderItem<N> = { kind: "turn", node }
    readerItemCache.set(node, item)
    return item
  })
