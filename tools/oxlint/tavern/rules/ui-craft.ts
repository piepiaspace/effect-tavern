// Modern web UI craft guardrails for packages/client/src/**/*.tsx:
// 1. `no-ui-mono`: keep UI chrome (labels, prose, inputs, placeholders, buttons) in proportional sans-serif;
//    reserve monospace strictly for semantic <code>, <pre>, <kbd> elements and explicitly allowlisted developer/technical files.
// 2. `no-hairline-divider`: separate UI hierarchy through tonal surface elevation and whitespace,
//    never directional divider borders (`border-t`/`border-b`/`border-l`/`border-r`/`divide-*`) or `--hairline`.
import { defineRule } from "@oxlint/plugins"
import type { ESTree } from "@oxlint/plugins"

const SEMANTIC_MONO_TAGS = new Set(["code", "pre", "kbd"])
const MONO_TOKEN = /(?:^|\s)(?:[\w-[\]]+:)*(?:font-mono|mono)(?=\s|$)/
const DIVIDER_TOKEN = /(?:^|\s)(?:[\w-[\]]+:)*(?:border-[tblr](?:-[\w-[\]:()]+)?|divide-[xy](?:-[\w-[\]]+)?)(?=\s|$)/
const HAIRLINE_CLASS = /--hairline\b/

/** Collect all static class string fragments from a JSX `class` / `className` attribute expression. */
const classStrings = (node: ESTree.Node | null | undefined, out: string[] = []): string[] => {
  if (!node) return out
  switch (node.type) {
    case "Literal":
      if (typeof node.value === "string") out.push(node.value)
      return out
    case "TemplateLiteral":
      for (const q of node.quasis) out.push(q.value.cooked ?? q.value.raw)
      for (const e of node.expressions) classStrings(e, out)
      return out
    case "ArrayExpression":
      for (const el of node.elements) classStrings(el, out)
      return out
    case "ObjectExpression":
      for (const prop of node.properties) {
        if (prop.type === "Property" && !prop.computed) {
          if (prop.key.type === "Identifier") out.push(prop.key.name)
          else if (prop.key.type === "Literal" && typeof prop.key.value === "string") out.push(prop.key.value)
        }
      }
      return out
    case "ConditionalExpression":
      classStrings(node.consequent, out)
      classStrings(node.alternate, out)
      return out
    case "LogicalExpression":
      classStrings(node.left, out)
      classStrings(node.right, out)
      return out
    case "JSXExpressionContainer":
      return classStrings(node.expression, out)
    default:
      return out
  }
}

const isClassAttr = (attr: ESTree.JSXAttribute | ESTree.JSXSpreadAttribute): attr is ESTree.JSXAttribute =>
  attr.type === "JSXAttribute" &&
  attr.name.type === "JSXIdentifier" &&
  (attr.name.name === "class" || attr.name.name === "className")

const tagName = (el: ESTree.JSXOpeningElement): string | undefined =>
  el.name.type === "JSXIdentifier" ? el.name.name : undefined

export const noUiMono = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Keep UI chrome, labels, inputs, and placeholders in proportional sans-serif instead of monospace.",
    },
    schema: [
      {
        type: "object",
        properties: { allow: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const allow = (context.options[0] as { allow?: readonly string[] } | undefined)?.allow ?? []
    const file = context.filename.replaceAll("\\", "/")
    if (allow.some((path) => file.endsWith(`/${path}`))) return {}
    return {
      JSXOpeningElement(el: ESTree.JSXOpeningElement) {
        const tag = tagName(el)
        if (tag !== undefined && SEMANTIC_MONO_TAGS.has(tag)) return
        for (const attr of el.attributes) {
          if (!isClassAttr(attr) || !attr.value) continue
          if (classStrings(attr.value).some((text) => MONO_TOKEN.test(text))) {
            context.report({
              node: attr,
              message:
                "Avoid `mono` / `font-mono` on UI chrome, labels, inputs, or placeholders; use proportional sans-serif (reserve monospace for <code>, <pre>, <kbd>).",
            })
          }
        }
      },
    }
  },
})

export const noHairlineDivider = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Separate UI hierarchy with tonal elevation and whitespace instead of hairline divider borders.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(el: ESTree.JSXOpeningElement) {
        for (const attr of el.attributes) {
          if (!isClassAttr(attr) || !attr.value) continue
          if (classStrings(attr.value).some((text) => DIVIDER_TOKEN.test(text) || HAIRLINE_CLASS.test(text))) {
            context.report({
              node: attr,
              message:
                "Avoid hairline or directional divider borders (`border-t`/`border-b`/`border-l`/`border-r`/`divide-*`); separate hierarchy with tonal surfaces and whitespace.",
            })
          }
        }
      },
    }
  },
})
