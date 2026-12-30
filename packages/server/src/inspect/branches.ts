// `tree`: the branches of one conversation, a line a node. A fork's side branches come first, one step in, and the line
// goes on under them at its own depth (the head's, or where the head is not, the newest), so a long story with many
// retries stays as narrow as its deepest retry. A run of nodes with nothing to say of them is folded into one line.
import type { NodeFacts } from "./facts.ts"
import { flat, heading, named, size, troubleLine } from "./print.ts"
import { answer, chosenOne, type Asked } from "./request.ts"
import { childrenOf, placeOf, scan, type Tree } from "./tree.ts"

interface Row {
  id: number
  parent: number | null
  depth: number
  turn: number
  onHead: boolean
  isHead: boolean
  children: number
  status: string
  sibling: string | null
  bytes: number
  tools: number
  failedTools: number
  media: number
  troubles: { where: string; code: string | null; message: string }[]
  excerpt: string
}

const REASON = 120
const rowOf = (tree: Tree, node: NodeFacts, depth: number): Row => ({
  id: node.id,
  parent: node.parent,
  depth,
  turn: tree.turns.get(node.id) ?? 0,
  onHead: tree.onPath.has(node.id),
  isHead: tree.conversation.head === node.id,
  children: childrenOf(tree, node.id).length,
  status: node.status,
  sibling: node.sibling,
  bytes: node.bytes,
  tools: node.tools,
  failedTools: node.toolFailures,
  media: node.media,
  troubles: node.troubles.map((t) => ({ where: t.where, code: t.code, message: t.message.slice(0, REASON) })),
  excerpt: node.excerpt,
})

/** Whether a turn did not come to its own end. */
const isIll = (node: NodeFacts): boolean =>
  node.troubles.length > 0 || node.status === "failed" || node.status === "truncated" || node.status === "stopped"

/** The nodes with an ill one at or under them. */
const illBranches = (tree: Tree): Set<number> => {
  const keep = new Set<number>()
  for (const node of tree.nodes.values())
    if (isIll(node)) {
      let at: NodeFacts | undefined = node
      while (at && !keep.has(at.id)) {
        keep.add(at.id)
        at = at.parent === null ? undefined : tree.nodes.get(at.parent)
      }
    }
  return keep
}

/** The line's own child among a fork's: the head's, else the newest. */
const onward = (tree: Tree, ids: number[]): number => {
  for (const id of ids) if (tree.onPath.has(id)) return id
  return ids[ids.length - 1]
}

const walk = (tree: Tree, keep: Set<number> | undefined): Row[] => {
  const rows: Row[] = []
  const seen = new Set<number>()
  const wanted = (ids: number[]): number[] => (keep ? ids.filter((id) => keep.has(id)) : ids)
  const todo: { id: number; depth: number }[] = []
  for (const id of wanted(tree.roots).reverse()) todo.push({ id, depth: 0 })
  while (todo.length) {
    const next = todo.pop()
    const node = next ? tree.nodes.get(next.id) : undefined
    if (!next || !node || seen.has(node.id)) continue
    seen.add(node.id)
    rows.push(rowOf(tree, node, next.depth))
    const under = wanted(childrenOf(tree, node.id))
    if (!under.length) continue
    const main = onward(tree, under)
    todo.push({ id: main, depth: next.depth })
    for (const id of [...under].reverse()) if (id !== main) todo.push({ id, depth: next.depth + 1 })
  }
  return rows
}

const line = (row: Row): string => {
  const marks = [
    `turn ${row.turn}`,
    row.status,
    ...(row.sibling ? [row.sibling] : []),
    ...(row.parent === null ? ["root"] : []),
    ...(row.isHead ? ["HEAD"] : []),
    ...(row.children > 1 ? [`fork ×${row.children}`] : []),
    ...(row.tools ? [`${row.tools} tools${row.failedTools ? ` (${row.failedTools} failed)` : ""}`] : []),
    ...(row.media ? [`${row.media} media`] : []),
  ]
  const indent = "│ ".repeat(row.depth)
  const ill = row.troubles.map((t) => `  ${troubleLine({ ...t, detail: {} }, REASON)}`).join("")
  return `${indent}${row.onHead ? "*" : "○"} #${row.id}  ${marks.join(" · ")}${ill}  ${flat(row.excerpt)}`
}

const FOLD = 6
const isQuiet = (row: Row, before: Row | undefined): boolean =>
  before !== undefined &&
  before.id === row.parent &&
  before.depth === row.depth &&
  row.children === 1 &&
  !row.isHead &&
  !row.troubles.length &&
  !row.sibling &&
  (row.status === "generated" || row.status === "supplied" || row.status === "omitted")

/** A quiet run keeps its first and last line, and says how many it leaves out. */
const folded = (rows: Row[]): string[] => {
  const lines: string[] = []
  let i = 0
  while (i < rows.length) {
    let end = i
    while (end < rows.length && isQuiet(rows[end], end ? rows[end - 1] : undefined)) end++
    const run = end - i
    if (run > FOLD) {
      lines.push(line(rows[i]))
      lines.push(`${"│ ".repeat(rows[i].depth)}⋮ #${rows[i + 1].id} to #${rows[end - 2].id}, ${run - 2} nodes`)
      lines.push(line(rows[end - 1]))
      i = end
    } else {
      lines.push(line(rows[i]))
      i++
    }
  }
  return lines
}

export const tree = ({ request, about, source }: Asked): string => {
  const c = chosenOne(source, request)
  const whole = scan(source, c)
  const keep = request.head ? whole.onPath : request.failed ? illBranches(whole) : undefined
  const rows = walk(whole, keep)
  let bytes = 0
  for (const node of whole.nodes.values()) bytes += node.bytes
  const result = {
    conversation: c,
    total: whole.nodes.size,
    shown: rows.length,
    notes: whole.notes,
    nodes: rows.map((r) => ({ ...r, leaves: placeOf(whole, r.id).leaves })),
  }
  return answer(request, about, result, () => [
    `${named(c)} · ${heading(about)}`,
    `${whole.nodes.size} nodes, ${size(bytes)}${keep ? `, ${rows.length} shown` : ""}`,
    ...whole.notes.map((n) => `! ${n}`),
    ...(keep && !rows.length ? [request.head ? "no head line" : "no failed, truncated or stopped turn"] : []),
    ...(request.full ? rows.map(line) : folded(rows)),
  ])
}
