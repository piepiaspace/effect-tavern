// One conversation's tree, from the light facts of its nodes: who stands under whom, the head's line, each node's turn
// number and where a branch leaves that line. A damaged tree still reads: a node whose parent is not there is a root,
// and one that only a loop of parents reaches is listed after the rest.
import { factsOf, type NodeFacts } from "./facts.ts"
import type { Conversation, RawNode, TreeSource } from "./source.ts"

export interface Tree {
  readonly conversation: Conversation
  readonly nodes: Map<number, NodeFacts>
  readonly roots: number[]
  readonly children: Map<number, number[]>
  /** The head's line, root first. */
  readonly path: number[]
  readonly onPath: Set<number>
  readonly turns: Map<number, number>
  readonly notes: string[]
}

const NONE: number[] = []
export const childrenOf = (tree: Tree, id: number): number[] => tree.children.get(id) ?? NONE

const lineTo = (nodes: Map<number, NodeFacts>, head: number | null): number[] => {
  const line: number[] = []
  const seen = new Set<number>()
  let at = head
  while (at !== null) {
    const node = nodes.get(at)
    if (!node || seen.has(at)) break
    seen.add(at)
    line.push(at)
    at = node.parent
  }
  return line.reverse()
}

const buildTree = (conversation: Conversation, nodes: Map<number, NodeFacts>, broken: number): Tree => {
  const notes: string[] = []
  const roots: number[] = []
  const children = new Map<number, number[]>()
  let orphans = 0
  const ids = [...nodes.keys()].sort((a, b) => a - b)
  for (const id of ids) {
    const parent = nodes.get(id)?.parent ?? null
    if (parent === null || !nodes.has(parent)) {
      if (parent !== null) orphans++
      roots.push(id)
      continue
    }
    const siblings = children.get(parent)
    if (siblings) siblings.push(id)
    else children.set(parent, [id])
  }

  const turns = new Map<number, number>()
  const number = (root: number) => {
    const stack = [root]
    while (stack.length) {
      const id = stack.pop()
      const node = id === undefined ? undefined : nodes.get(id)
      if (!node || turns.has(node.id)) continue
      const before = node.parent === null ? 0 : (turns.get(node.parent) ?? 0)
      turns.set(node.id, before + (node.isTurn ? 1 : 0))
      for (const child of children.get(node.id) ?? NONE) stack.push(child)
    }
  }
  for (const root of roots) number(root)
  let looped = 0
  for (const id of ids)
    if (!turns.has(id)) {
      looped++
      roots.push(id)
      number(id)
    }

  const { head } = conversation
  if (broken) notes.push(`${broken} nodes hold damaged JSON and are left out`)
  if (orphans) notes.push(`${orphans} nodes name a parent that is not there: each is read as a root`)
  if (looped) notes.push(`${looped} loops of parents, each entered at its smallest id`)
  if (head !== null && !nodes.has(head)) notes.push(`the head, #${head}, is not among the nodes`)
  const path = lineTo(nodes, head)
  return { conversation, nodes, roots, children, path, onPath: new Set(path), turns, notes }
}

/** The tree of a conversation; `visit` sees each node's JSON as it goes by, with the facts kept of it. */
export const scan = (source: TreeSource, c: Conversation, visit?: (node: RawNode, facts: NodeFacts) => void): Tree => {
  const nodes = new Map<number, NodeFacts>()
  const broken = source.each(c, (node) => {
    const facts = factsOf(node.id, node.parent, node.bytes, node.json)
    nodes.set(node.id, facts)
    if (visit) visit(node, facts)
  })
  return buildTree(c, nodes, broken)
}

/** Where a node stands: on the head's line, or off it, and then the last node the two lines share. */
export interface Place {
  readonly turn: number
  readonly onHead: boolean
  readonly leaves: number | null
}
export const placeOf = (tree: Tree, id: number): Place => {
  const turn = tree.turns.get(id) ?? 0
  if (tree.onPath.has(id)) return { turn, onHead: true, leaves: null }
  const seen = new Set<number>()
  let at = tree.nodes.get(id)?.parent ?? null
  while (at !== null && !tree.onPath.has(at) && !seen.has(at)) {
    seen.add(at)
    at = tree.nodes.get(at)?.parent ?? null
  }
  return { turn, onHead: false, leaves: at !== null && tree.onPath.has(at) ? at : null }
}
export const placeText = (p: Place): string =>
  `turn ${p.turn}, ${p.onHead ? "head line" : p.leaves === null ? "another thread" : `branch off #${p.leaves}`}`
