// `t()` answers in the language of the moment. Said in JSX, a memo or a toast that is right; kept (in a signal, an
// atom, an error, an element's text) it stays in that language after a switch. State keeps `words(() => t(...))` or the
// key (packages/client/src/i18n.ts); text written by hand takes its `phrase` in an effect's compute.
import { defineRule } from "@oxlint/plugins"
import type { ESTree } from "@oxlint/plugins"

const KEEPERS = new Set(["registry.set", "registry.update"])
const keeps = (call: ESTree.CallExpression): boolean => {
  const { callee } = call
  if (callee.type === "Identifier") return /^set[A-Z]/.test(callee.name)
  if (callee.type !== "MemberExpression" || callee.computed || callee.property.type !== "Identifier") return false
  const owner = callee.object.type === "Identifier" ? callee.object.name : ""
  return callee.property.name === "setAttribute" || KEEPERS.has(`${owner}.${callee.property.name}`)
}

export const noKeptTranslation = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep words or their key in state, never a translated string." },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(call: ESTree.CallExpression) {
        if (call.callee.type !== "Identifier" || call.callee.name !== "t") return
        for (let at: ESTree.Node | null = call.parent; at; at = at.parent) {
          // read later, when the function is called
          if (at.type === "ArrowFunctionExpression" || at.type === "FunctionExpression") return
          if (at.type === "FunctionDeclaration" || at.type === "JSXExpressionContainer") return
          const kept =
            (at.type === "CallExpression" && keeps(at)) ||
            (at.type === "NewExpression" && at.callee.type === "Identifier" && /Error$/.test(at.callee.name)) ||
            (at.type === "AssignmentExpression" && at.left.type === "MemberExpression")
          if (!kept) continue
          context.report({
            node: call,
            message:
              "A translated string kept here stays in the old language after a switch: keep `words(() => t(...))` or the key, or take a `phrase` in an effect's compute (i18n.ts).",
          })
          return
        }
      },
    }
  },
})
