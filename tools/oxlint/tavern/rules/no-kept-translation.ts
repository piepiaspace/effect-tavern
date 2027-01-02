// `t()` answers in the language of the moment. Said in JSX, a memo or a toast that is right; kept (in a signal, an
// atom, an error, an element's text) it stays in that language after a switch. State keeps `words(() => t(...))` or the
// key (packages/client/src/i18n.ts); text written by hand takes its `phrase` in an effect's compute.
import { defineRule } from "vite-plus/lint/plugins"
import type { ESTree } from "vite-plus/lint/plugins"

const KEEPERS = new Set(["registry.set", "registry.update", "Atom.make"])
const keeps = (call: ESTree.CallExpression, updater = false): boolean => {
  const { callee } = call
  if (callee.type === "Identifier") return (!updater && callee.name === "createSignal") || /^set[A-Z]/.test(callee.name)
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier") return false
  const owner = callee.object.type === "Identifier" ? callee.object.name : ""
  const method = `${owner}.${callee.property.name}`
  return updater ? method === "registry.update" : callee.property.name === "setAttribute" || KEEPERS.has(method)
}

export const noKeptTranslation = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep words or their key in state, never a translated string." },
    schema: [],
  },
  create(context) {
    function kept(node: ESTree.Node, followLocal = true): boolean {
      for (let at: ESTree.Node | null = node.parent; at; node = at, at = at.parent) {
        if (at.type === "SequenceExpression" && at.expressions.at(-1) !== node) return false
        if (at.type === "ExpressionStatement" || at.type === "JSXExpressionContainer") return false
        if (at.type === "FunctionDeclaration") return false
        if (at.type === "ArrowFunctionExpression" || at.type === "FunctionExpression") {
          // An updater returns a value to the setter. A nested callback (e.g. words) reads it later.
          return at.parent.type === "CallExpression" && keeps(at.parent, true) && at.parent.arguments.includes(at)
        }
        if (at.type === "VariableDeclarator") {
          if (!followLocal || at.id.type !== "Identifier") return false
          if (at.parent.type !== "VariableDeclaration" || at.parent.kind !== "const") return false
          const [local] = context.sourceCode.getDeclaredVariables(at)
          return !!local?.references.some((ref) => ref.isRead() && kept(ref.identifier, false))
        }
        if (at.type === "CallExpression" && keeps(at)) return true
        if (at.type === "NewExpression" && at.callee.type === "Identifier" && at.callee.name.endsWith("Error"))
          return true
        if (at.type === "AssignmentExpression" && at.left.type === "MemberExpression") return true
      }
      return false
    }
    return {
      CallExpression(call: ESTree.CallExpression) {
        if (call.callee.type !== "Identifier" || call.callee.name !== "t" || !kept(call)) return
        context.report({
          node: call,
          message:
            "A translated string kept here stays in the old language after a switch: keep `words(() => t(...))` or the key, or take a `phrase` in an effect's compute (i18n.ts).",
        })
      },
    }
  },
})
