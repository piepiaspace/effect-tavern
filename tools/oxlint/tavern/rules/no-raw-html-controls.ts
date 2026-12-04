// Interactive controls and overlays in packages/client/src/ are built on @ui-sdk primitives (or shared wrappers in
// controls.tsx), never raw <select>, <dialog>, [popover], or <input type="checkbox">.
import { defineRule } from "@oxlint/plugins"
import type { ESTree } from "@oxlint/plugins"

const BANNED_ELEMENTS = new Set(["select", "dialog"])

const attrName = (a: ESTree.JSXAttribute | ESTree.JSXSpreadAttribute): string | undefined =>
  a.type === "JSXAttribute" && a.name.type === "JSXIdentifier" ? a.name.name : undefined

const isCheckboxInput = (el: ESTree.JSXOpeningElement): boolean => {
  if (el.name.type !== "JSXIdentifier" || el.name.name !== "input") return false
  return el.attributes.some(
    (a) =>
      a.type === "JSXAttribute" &&
      a.name.type === "JSXIdentifier" &&
      a.name.name === "type" &&
      a.value?.type === "Literal" &&
      a.value.value === "checkbox",
  )
}

export const noRawHtmlControls = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Build controls and overlays on @ui-sdk primitives instead of raw HTML controls." },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(node: ESTree.JSXOpeningElement) {
        if (node.name.type === "JSXIdentifier" && BANNED_ELEMENTS.has(node.name.name)) {
          context.report({
            node,
            message: `Avoid raw <${node.name.name}>; use @ui-sdk/solid or shared wrappers in controls.tsx.`,
          })
          return
        }
        if (isCheckboxInput(node)) {
          context.report({
            node,
            message: 'Avoid raw <input type="checkbox">; use Switch or Tick from controls.tsx (@ui-sdk/solid).',
          })
          return
        }
        for (const attr of node.attributes) {
          if (attrName(attr) === "popover") {
            context.report({
              node: attr,
              message: "Avoid raw [popover] attribute; use Popover from @ui-sdk/solid/popover.",
            })
          }
        }
      },
    }
  },
})
