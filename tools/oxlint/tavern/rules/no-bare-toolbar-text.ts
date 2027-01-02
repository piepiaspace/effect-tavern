// Guard against bare text-only ghost buttons replacing proper UI controls inside <header> or alongside .icon buttons.
import { defineRule } from "vite-plus/lint/plugins"
import type { ESTree } from "vite-plus/lint/plugins"

const tagName = (el: ESTree.JSXOpeningElement): string | undefined =>
  el.name.type === "JSXIdentifier" ? el.name.name : undefined

const staticClassTokens = (el: ESTree.JSXOpeningElement): Set<string> => {
  const tokens = new Set<string>()
  const addStr = (s: string) => {
    for (const part of s.trim().split(/\s+/)) if (part) tokens.add(part)
  }
  for (const attr of el.attributes) {
    if (attr.type !== "JSXAttribute" || attr.name.type !== "JSXIdentifier" || attr.name.name !== "class") continue
    if (attr.value?.type === "Literal" && typeof attr.value.value === "string") {
      addStr(attr.value.value)
    } else if (attr.value?.type === "JSXExpressionContainer") {
      const expr = attr.value.expression
      if (expr.type === "ArrayExpression") {
        for (const item of expr.elements) {
          if (item?.type === "Literal" && typeof item.value === "string") addStr(item.value)
        }
      } else if (expr.type === "ObjectExpression") {
        for (const prop of expr.properties) {
          if (prop.type !== "Property" || prop.computed) continue
          const key =
            prop.key.type === "Identifier"
              ? prop.key.name
              : prop.key.type === "Literal" && typeof prop.key.value === "string"
                ? prop.key.value
                : undefined
          if (key && prop.value.type === "Literal" && prop.value.value === true) addStr(key)
        }
      }
    }
  }
  return tokens
}

const isButtonEl = (node: ESTree.JSXElement): boolean => {
  const name = tagName(node.openingElement)
  return name === "button" || name === "Button"
}

const isIconButton = (node: ESTree.JSXElement): boolean => {
  const name = tagName(node.openingElement)
  if (name !== "button" && name !== "Button" && name !== "a") return false
  return staticClassTokens(node.openingElement).has("icon")
}

const isGhostButton = (node: ESTree.JSXElement): boolean => {
  if (!isButtonEl(node)) return false
  const cls = staticClassTokens(node.openingElement)
  return cls.has("btn") && cls.has("ghost")
}

/** True when the button renders at least one visual icon/component child (e.g. `<Plus />`, `<svg>`). */
const hasIconChild = (node: ESTree.JSXElement): boolean => {
  for (const child of node.children) {
    if (child.type !== "JSXElement") continue
    const name = tagName(child.openingElement)
    if (!name) continue
    if (name === "svg" || /^[A-Z]/.test(name)) return true
    if (hasIconChild(child)) return true
  }
  return false
}

export const noBareToolbarText = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow bare text-only ghost buttons in <header> or alongside .icon toolbar buttons; use an .icon button with aria-label or a .btn with an icon.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXElement(node: ESTree.JSXElement) {
        if (!isGhostButton(node) || hasIconChild(node)) return
        const parent = node.parent
        if (!parent || parent.type !== "JSXElement") return
        const inHeader = tagName(parent.openingElement) === "header"
        const besideIcon = parent.children.some((c) => c.type === "JSXElement" && c !== node && isIconButton(c))
        if (!inHeader && !besideIcon) return
        context.report({
          node: node.openingElement,
          message:
            "Avoid bare text-only ghost button in a header/toolbar; use an .icon button with aria-label or include an icon.",
        })
      },
    }
  },
})
