import { defineRule, type ESTree, type SourceCode } from "vite-plus/lint/plugins"
import { isFunction, keyName, resolveIdentifier } from "../../anti-slop-effect/shared/effect-modules.ts"

// Resolve the import at the use site. A local parameter named Effect is a different binding.
export function effectApi(source: SourceCode, node: ESTree.Node) {
  const object = node.type === "MemberExpression" ? node.object : node
  if (object.type !== "Identifier") return
  const def = resolveIdentifier(source, object)?.defs[0]
  if (def?.type !== "ImportBinding" || def.parent?.type !== "ImportDeclaration") return
  const path = def.parent.source.value
  const named = def.node.type === "ImportSpecifier" ? keyName(def.node.imported) : undefined
  if (node.type === "MemberExpression") {
    const module = path === "effect" ? named : path.split("/")[1]
    if ((path === "effect" || path === `effect/${module}`) && module && !node.computed)
      return { module, method: keyName(node.property) }
  } else if (path.startsWith("effect/") && named) return { module: path.slice(7), method: named }
}

function defects(method: "die" | "orDie") {
  return defineRule({
    create(context) {
      function check(node: ESTree.Node) {
        const api = effectApi(context.sourceCode, node)
        if (api?.method === method && ["Effect", "Stream", "Layer"].includes(api.module))
          context.report({ node, message: "Preserve the typed error. Document an invariant failure at the call site." })
      }
      return {
        MemberExpression: check,
        Identifier(node) {
          if (node.parent?.type !== "ImportSpecifier" && node.parent?.type !== "MemberExpression") check(node)
        },
      }
    },
  })
}

export const noDie = defects("die")
export const noOrDie = defects("orDie")

export const noYieldInLoop = defineRule({
  create(context) {
    const loops = new Set(["ForStatement", "ForOfStatement", "ForInStatement", "WhileStatement", "DoWhileStatement"])
    return {
      YieldExpression(node) {
        if (!node.delegate) return
        let inLoop = false
        let child: ESTree.Node = node
        for (let p: ESTree.Node | null = node.parent; p; child = p, p = p.parent) {
          if (loops.has(p.type) && "body" in p && p.body === child) inLoop = true
          if (!isFunction(p)) continue
          if (!inLoop || !p.generator || p.parent?.type !== "CallExpression") return
          const callee = p.parent.callee
          const api = effectApi(context.sourceCode, callee.type === "CallExpression" ? callee.callee : callee)
          if (api?.module === "Effect" && ["gen", "fn", "fnUntraced"].includes(api.method ?? ""))
            context.report({
              node,
              message: "Use Effect.forEach, Effect.iterate or Effect.whileLoop to sequence effects.",
            })
          return
        }
      },
    }
  },
})

// A defect exception must be local and explain the violated invariant.
const documentedException = (rules: RegExp) =>
  defineRule({
    create(context) {
      return {
        Program() {
          for (const comment of context.sourceCode.getAllComments()) {
            const [directive, ...reason] = comment.value.trim().split(/\s+--\s+/)
            if (
              /^(?:oxlint|eslint)-disable\b/.test(directive) &&
              rules.test(directive) &&
              (!directive.startsWith("oxlint-disable-next-line ") || !reason.join(" ").trim())
            )
              context.report({
                loc: comment.loc,
                message: "Use oxlint-disable-next-line and explain the invariant after --.",
              })
          }
        },
      }
    },
  })

export const documentedDefect = documentedException(/\btavern\/no-effect-(?:or-)?die\b/)
export const documentedIdAssertion = documentedException(/\btavern\/no-id-assertion\b/)
