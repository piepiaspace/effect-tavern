// The reading line the reader draws: root → head (`path`), each turn's siblings (`childrenByParent`), what an open
// draft leaves of it (`drawn`), the last turn and the one before (`latest`), a node's name in the chrome, the head
// that still owes its record (`isUnsettledHead`), and the edit in place that the system's back closes (`editCloser`).
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { closable, type Closable } from "./back.ts"
import { storyCard } from "./card-view.ts"
import { compiledOf } from "./card-state.ts"
import { t } from "./i18n.ts"
import { page } from "./tab-state.ts"
import { type Draft, draftParent, editing, type Id, log } from "./turn-state.ts"

/** Two lines of the same turns, each the same node. */
export const sameLine = (a: readonly Node[], b: readonly Node[]): boolean =>
  a === b || (a.length === b.length && a.every((n, i) => n === b[i]))
/** The reading line: root → head; the same line while its turns are the same, whatever else the log was written for. */
const emptyPath: Node[] = []
export const path = Atom.make(
  (get) => {
    const l = get(log)
    return l.head === null ? emptyPath : L.path(l)
  },
  { equals: sameLine },
)
/** Every parent's children indexed in one O(N) pass, sorted by id: `Section` reads siblings in O(1) instead of scanning the log. */
export const childrenByParent = Atom.make((get): ReadonlyMap<Id | null, readonly Node[]> => {
  const map = new Map<Id | null, Node[]>()
  for (const n of get(log).nodes.values()) {
    const bucket = map.get(n.parent)
    if (bucket) bucket.push(n)
    else map.set(n.parent, [n])
  }
  for (const bucket of map.values()) {
    if (bucket.length > 1) bucket.sort((a, b) => a.id - b.id)
  }
  return map
})

/** Per-parent sibling lookup backed by a keyed projection so adding a turn under parent P wakes only turns under P. */
export const siblingsOf = Atom.parentIndex<Node>(() => log())
/** What the reader draws of the reading line: all of it, or down to a draft's parent while the draft is written (a
 *  sibling of a past turn cuts the line there; a root's draft leaves nothing above). */
export const drawn = (line: Node[], d: Pick<Draft, "parent"> | null): Node[] =>
  d ? line.slice(0, line.findIndex((n) => n.id === d.parent) + 1) : line
// The system's back cancels the edit, as Escape does (back.ts). It is a step only while the editor is on the page:
// `editing` outlives its node's place on the line (another version checked out above it, a draft written above it),
// and a step with no editor to close would be a back that does nothing. Registered here, ahead of the page stack
// (pages.ts imports this module before it registers its own), so a page opened over the reader is stepped out of first and the edit under it still
// counts. The line and the draft's parent are read only while an edit is open, and never the draft's prose: a streamed
// frame wakes nothing here (#248).
export const editCloser: Closable = {
  steps: () => {
    const id = editing()
    if (id === null) return 0
    const parent = draftParent()
    return drawn(path(), parent === undefined ? null : { parent }).some((n) => n.id === id) ? 1 : 0
  },
  close: () => registry.set(editing, null),
}
const offEditing = closable(editCloser)
import.meta.hot?.dispose(offEditing) // a hot reload registers the new module's own

/** The last node on the reading line and the one before it (its parent): what the header's dot, the Status table and
 *  the desktop's inline Record read. */
export const latest = Atom.make((get) => {
  const line = get(path)
  const node = line.at(-1)
  return node ? { node, prev: line.at(-2) } : null
})

/** A node's name in the chrome: its place on the reading line, or its id when it is off the line. */
export const turnOf = (line: readonly { readonly id: Id }[], id: Id): string => {
  const i = line.findIndex((n) => n.id === id)
  return i >= 0 ? t("common.turnN", { n: i + 1 }) : `#${id}`
}

export const prose = (n: Node): string => n.prose

/** A missing record is actionable only on the visible reader's head: a turn whose plan opened record and that has no
 *  record outcome (it stopped before), on a card whose state a record moves (runtime scene.ts: no state, no record). */
const unsettledHead = Atom.make((get) => {
  if (get(page) !== "reader") return null
  const tree = get(log)
  const head = tree.head
  if (head === null) return null
  const node = tree.nodes.get(head)
  if (!node?.plan || node.plan.record === "off" || node.stages?.record) return null
  const view = storyCard.current
  return view && !compiledOf(view.state).isEmpty ? head : null
})
export const isUnsettledHead = Atom.selector<Id>(() => unsettledHead())
