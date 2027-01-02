// What counts as a test runner's API, for every rule that looks at tests.
import type { ESTree, SourceCode } from "vite-plus/lint/plugins"
import { keyName, resolveIdentifier } from "../../anti-slop-effect/shared/effect-modules.ts"

type Node = ESTree.Node

/** The import a name stands for. */
export function binding(source: SourceCode, node: Node) {
  if (node.type !== "Identifier") return
  const def = resolveIdentifier(source, node)?.defs[0]
  if (def?.type !== "ImportBinding" || def.parent?.type !== "ImportDeclaration") return
  return {
    module: def.parent.source.value,
    name: def.node.type === "ImportSpecifier" ? keyName(def.node.imported) : "default",
  }
}

const runners = new Set(["bun:test", "node:test", "vitest", "vite-plus/test", "@effect/vitest", "@jest/globals"])

/** Whether `node` is one of a runner's `names`: imported, global, or the `it` a layer hands its tests. */
export function testApi(source: SourceCode, node: Node, names: readonly string[]) {
  if (node.type !== "Identifier") return false
  const imported = binding(source, node)
  if (imported) return runners.has(imported.module) && names.includes(imported.name ?? "")
  const def = resolveIdentifier(source, node)?.defs[0]
  return names.includes(node.name) && (!def || def.type === "Parameter")
}

/** The name a callee starts from: `it` in `it(…)`, `it.effect.prop(…)` and `it.effect.each(cases)(…)`. */
export function calleeRoot(callee: Node): Node {
  let n = callee
  for (;;) {
    if (n.type === "MemberExpression") n = n.object
    else if (n.type === "CallExpression") n = n.callee
    else if (n.type === "TaggedTemplateExpression") n = n.tag
    else return n
  }
}
