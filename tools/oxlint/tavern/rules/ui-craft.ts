// Modern web UI craft guardrails for packages/client/src/**/*.tsx:
// 1. `no-ui-mono`: keep UI chrome (labels, prose, inputs, placeholders, buttons) in proportional sans-serif;
//    reserve monospace strictly for semantic <code>, <pre>, <kbd> elements and explicitly allowlisted developer/technical files.
// 2. `no-hairline-divider`: separate UI hierarchy through tonal surface elevation and whitespace,
//    never directional divider borders (`border-t`/`border-b`/`border-l`/`border-r`/`divide-*`) or `--hairline`.
// 3. `no-button-guidance-arrow`: a text button says what it does in words; an arrow after them is a web page's
//    "learn more". Icon keys (`.icon`), disclosure heads and drill-down rows keep theirs.
// 4. `no-ui-slop`: no hand cursor on a control, and no zero-padded index (`01`, `02`).
import { defineRule } from "vite-plus/lint/plugins"
import type { ESTree } from "vite-plus/lint/plugins"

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

const isClassAttr = (
  attr: ESTree.JSXAttribute | ESTree.JSXSpreadAttribute,
): attr is ESTree.JSXAttribute & { name: ESTree.JSXIdentifier & { name: "class" | "className" } } =>
  attr.type === "JSXAttribute" &&
  attr.name.type === "JSXIdentifier" &&
  (attr.name.name === "class" || attr.name.name === "className")

const tagName = (el: ESTree.JSXOpeningElement): string | undefined =>
  el.name.type === "JSXIdentifier" ? el.name.name : undefined

const GUIDANCE_ARROWS = new Set(["Jump", "Next", "Back", "Change"])
const BTN_TOKEN = /(?:^|\s)btn(?=\s|$)/
const POINTER_TOKEN = /(?:^|\s)(?:[\w-[\]]+:)*cursor-pointer(?=\s|$)/

/** The first guidance arrow these nodes draw, wherever in them it stands: in a child, a `<Show>`, a condition. */
const firstArrow = (nodes: readonly (ESTree.Node | null)[]): ESTree.JSXElement | undefined => {
  for (const node of nodes) {
    const found = arrowIn(node)
    if (found) return found
  }
  return undefined
}
const arrowIn = (node: ESTree.Node | null | undefined): ESTree.JSXElement | undefined => {
  if (!node) return undefined
  switch (node.type) {
    case "JSXElement": {
      const tag = tagName(node.openingElement)
      if (tag !== undefined && GUIDANCE_ARROWS.has(tag)) return node
      return firstArrow([...node.openingElement.attributes, ...node.children])
    }
    case "JSXFragment":
      return firstArrow(node.children)
    case "JSXAttribute":
      return arrowIn(node.value)
    case "JSXExpressionContainer":
      return arrowIn(node.expression)
    case "ConditionalExpression":
      return firstArrow([node.consequent, node.alternate])
    case "LogicalExpression":
      return firstArrow([node.left, node.right])
    case "ArrowFunctionExpression":
      return arrowIn(node.body)
    default:
      return undefined
  }
}

export const noButtonGuidanceArrow = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep directional guidance arrows out of text buttons (`.btn`)." },
    schema: [],
  },
  create(context) {
    return {
      JSXElement(node: ESTree.JSXElement) {
        const el = node.openingElement
        const tag = tagName(el)
        if (tag !== "button" && tag !== "Button") return
        const isText = el.attributes.some(
          (attr) => isClassAttr(attr) && classStrings(attr.value).some((text) => BTN_TOKEN.test(text)),
        )
        if (!isText) return
        const arrow = firstArrow(node.children)
        if (!arrow) return
        context.report({
          node: arrow.openingElement,
          message:
            "Avoid a guidance arrow inside a text button (`.btn`); its words say where it goes. An `.icon` key or a drill-down row may carry one.",
        })
      },
    }
  },
})

export const noUiSlop = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Keep the hand cursor and zero-padded indices out of the interface." },
    schema: [],
  },
  create(context) {
    const cursor = "Avoid `cursor: pointer`; a control keeps the default cursor, as a desktop app's does."
    const isTsx = context.filename.endsWith(".tsx")
    return {
      JSXAttribute(attr: ESTree.JSXAttribute) {
        if (isClassAttr(attr)) {
          if (classStrings(attr.value).some((text) => POINTER_TOKEN.test(text)))
            context.report({ node: attr, message: cursor })
          return
        }
        if (attr.name.type !== "JSXIdentifier" || attr.name.name !== "style") return
        const style = attr.value?.type === "JSXExpressionContainer" ? attr.value.expression : undefined
        if (style?.type !== "ObjectExpression") return
        for (const prop of style.properties) {
          if (prop.type !== "Property" || prop.computed) continue
          const key = prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "Literal" ? prop.key.value : ""
          if (key === "cursor" && prop.value.type === "Literal" && prop.value.value === "pointer")
            context.report({ node: prop, message: cursor })
        }
      },
      CallExpression(node: ESTree.CallExpression) {
        if (!isTsx || node.callee.type !== "MemberExpression" || node.callee.computed) return
        if (node.callee.property.type !== "Identifier" || node.callee.property.name !== "padStart") return
        const [width, fill] = node.arguments
        if (width?.type === "Literal" && width.value === 2 && fill?.type === "Literal" && fill.value === "0")
          context.report({
            node,
            message: "Avoid a zero-padded index (`01`); write the number, with `tabular-nums` where a column needs it.",
          })
      },
    }
  },
})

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
