// `summary`: what the file is, each conversation's shape and what went wrong in it, and what takes the space.
import type { NodeFacts } from "./facts.ts"
import { factLines, flat, heading, more, named, size } from "./print.ts"
import { isObj, num, type Obj } from "./raw.ts"
import { answer, chosen, limitOf, type Asked } from "./request.ts"
import type { Blob, Conversation } from "./source.ts"
import { scan, type Tree } from "./tree.ts"

interface Shape {
  kind: string
  id: number | null
  title: string | null
  card: string | null
  head: number | null
  nodes: number
  bytes: number
  /** Nodes and turns on the head's line. */
  depth: number
  turns: number
  roots: number
  branches: number
  forks: number
  failed: number
  /** Nodes whose own turn stands, with a stage that failed on them. */
  failedStages: number
  truncated: number
  stopped: number
  pending: number
  tools: number
  failedTools: number
  /** Pictures and sounds its nodes' records name. */
  media: number
  /** Hashes its nodes name that the file has no text for. */
  missingTexts: number
  notes: string[]
}

interface TopNode {
  conversation: number | null
  node: number
  bytes: number
  status: string
  excerpt: string
}

const shapeOf = (tree: Tree, missingTexts: number): Shape => {
  const c = tree.conversation
  const shape: Shape = {
    kind: c.kind,
    id: c.id,
    title: c.title,
    card: c.card,
    head: c.head,
    nodes: tree.nodes.size,
    bytes: 0,
    depth: tree.path.length,
    turns: tree.path.length ? (tree.turns.get(tree.path[tree.path.length - 1]) ?? 0) : 0,
    roots: tree.roots.length,
    branches: 0,
    forks: 0,
    failed: 0,
    failedStages: 0,
    truncated: 0,
    stopped: 0,
    pending: 0,
    tools: 0,
    failedTools: 0,
    media: 0,
    missingTexts,
    notes: tree.notes,
  }
  for (const node of tree.nodes.values()) {
    const under = tree.children.get(node.id)
    if (!under) shape.branches++
    else if (under.length > 1) shape.forks++
    shape.bytes += node.bytes
    shape.tools += node.tools
    shape.failedTools += node.toolFailures
    shape.media += node.media
    if (node.status === "failed") shape.failed++
    else if (node.troubles.length) shape.failedStages++
    if (node.status === "truncated") shape.truncated++
    if (node.status === "stopped") shape.stopped++
    if (node.status === "pending") shape.pending++
  }
  return shape
}

const counted = (n: number, what: string): string[] => (n ? [`${n} ${what}`] : [])
const shapeLines = (c: Conversation, s: Shape): string[] => {
  const ill = [
    ...counted(s.failed, "failed"),
    ...counted(s.failedStages, "with a failed stage"),
    ...counted(s.truncated, "truncated"),
    ...counted(s.stopped, "stopped"),
    ...counted(s.pending, "pending"),
    ...counted(s.failedTools, `of ${s.tools} tool calls failed`),
    ...counted(s.missingTexts, "named texts missing"),
  ]
  return [
    named(c),
    `  ${s.nodes} nodes, ${s.branches} branches, ${s.forks} forks, ${s.roots} roots · head ${s.head === null ? "none" : `#${s.head}`}, ${s.depth} nodes deep, ${s.turns} turns · ${size(s.bytes)}${s.media ? ` · ${s.media} media` : ""}`,
    ...(ill.length ? [`  ✗ ${ill.join(", ")}`] : []),
    ...s.notes.map((n) => `  ! ${n}`),
  ]
}

const refText = (b: Blob): string => {
  if (!b.refs.length) return b.kinds.length ? "" : "no node names it"
  const first = b.refs.slice(0, 3).map((r) => `${r.conversation === null ? "" : r.conversation}#${r.node}`)
  return `${first.join(" ")}${b.refCount > 3 ? ` +${b.refCount - 3}` : ""}`
}
export const blobLine = (b: Blob): string =>
  `  ${size(b.bytes).padStart(9)}  ${b.hash.slice(0, 16)}  ${[b.kinds.join("+"), refText(b)].filter((s) => s !== "").join("  ")}`

/** A library's own facts, in words: its version stands in the heading, and a table with no rows goes unsaid. */
const libraryLines = (facts: Obj): string[] => {
  const pages = facts["pages"]
  const rows = facts["rows"]
  const out: string[] = []
  if (isObj(pages))
    out.push(
      `${num(pages["page_count"]) ?? 0} pages of ${size(num(pages["page_size"]) ?? 0)}, ${num(pages["freelist_count"]) ?? 0} of them free`,
    )
  if (isObj(rows)) {
    const filled = Object.keys(rows).filter((name) => rows[name] !== 0)
    out.push(`rows ${filled.map((name) => `${flat(name)} ${num(rows[name]) ?? 0}`).join(", ")}`)
  }
  return out
}

export const summary = ({ request, about, source }: Asked): string => {
  const limit = limitOf(request)
  const conversations = chosen(source, request)
  const shapes: Shape[] = []
  let largest: TopNode[] = []
  const bySize = () => {
    largest.sort((a, b) => b.bytes - a.bytes || a.node - b.node)
    if (limit) largest = largest.slice(0, limit)
  }
  for (const c of conversations) {
    const missing = new Set<string>()
    const known = new Set<string>()
    const keep = (facts: NodeFacts) => {
      for (const hash of facts.names)
        if (!known.has(hash)) {
          known.add(hash)
          if (source.body(hash) === undefined) missing.add(hash)
        }
      largest.push({
        conversation: c.id,
        node: facts.id,
        bytes: facts.bytes,
        status: facts.status,
        excerpt: facts.excerpt,
      })
      if (limit && largest.length > limit * 20) bySize()
    }
    const tree = scan(source, c, (_, facts) => keep(facts))
    shapes.push(shapeOf(tree, missing.size))
  }
  bySize()
  const only = request.story === null && request.chat === null ? undefined : conversations[0]
  const blobs = source.blobs(only, limit)
  const result = {
    bytes: about.bytes,
    facts: about.facts,
    notes: about.notes,
    conversations: shapes,
    largestNodes: largest,
    texts: { count: blobs.total, bytes: blobs.bytes, largest: blobs.top },
  }
  return answer(request, about, result, () => {
    const facts = about.format === "library" ? libraryLines(about.facts) : factLines(about.facts)
    const lines = [heading(about), ...facts, ...about.notes.map((n) => `! ${n}`), ""]
    const shown = limit ? shapes.slice(0, limit) : shapes
    for (let i = 0; i < shown.length; i++) lines.push(...shapeLines(conversations[i], shown[i]))
    lines.push(...more(shown.length, shapes.length, "conversations"))
    if (largest.length) lines.push("", "largest nodes")
    const several = conversations.length > 1
    for (const n of largest)
      lines.push(
        `  ${size(n.bytes).padStart(9)}  ${several ? `${n.conversation ?? "?"}` : ""}#${n.node}  ${n.status}  ${flat(n.excerpt)}`,
      )
    if (blobs.total)
      lines.push("", `texts kept by hash: ${blobs.total}, ${size(blobs.bytes)}`, ...blobs.top.map(blobLine))
    return lines
  })
}
