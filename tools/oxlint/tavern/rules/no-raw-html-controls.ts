// Interactive controls and overlays in packages/client/src/ are built on @ui-sdk primitives (or shared wrappers in
// controls.tsx), never raw <select>, <dialog>, [popover], or <input type="checkbox">; and words are written in the
// fields of fields.tsx (TextInput, TextArea, Manuscript, SearchField, InlineSearch, SecretInput), never in a raw
// <input> or <textarea>. A file picker (`type="file"`, literal) has no face and stays raw. `allow` names the files that
// are themselves such a field: fields.tsx, and the composers.
import { defineRule } from "vite-plus/lint/plugins"
import type { ESTree } from "vite-plus/lint/plugins"

const BANNED_ELEMENTS = new Set(["select", "dialog"])
const FIELD_ELEMENTS = new Set(["input", "textarea"])

const attrName = (a: ESTree.JSXAttribute | ESTree.JSXSpreadAttribute): string | undefined =>
  a.type === "JSXAttribute" && a.name.type === "JSXIdentifier" ? a.name.name : undefined

/** The element's `type`, where it is written as a literal (`type="file"` or `type={"file"}`). */
const literalType = (el: ESTree.JSXOpeningElement): string | undefined => {
  for (const a of el.attributes) {
    if (a.type !== "JSXAttribute" || attrName(a) !== "type") continue
    const value = a.value?.type === "JSXExpressionContainer" ? a.value.expression : a.value
    return value?.type === "Literal" && typeof value.value === "string" ? value.value : undefined
  }
  return undefined
}

export const noRawHtmlControls = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Build controls, fields and overlays on shared primitives instead of raw HTML controls." },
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
    const ownsFields = allow.some((path) => file.endsWith(`/${path}`))
    return {
      JSXOpeningElement(node: ESTree.JSXOpeningElement) {
        const tag = node.name.type === "JSXIdentifier" ? node.name.name : undefined
        if (tag !== undefined && BANNED_ELEMENTS.has(tag)) {
          context.report({
            node,
            message: `Avoid raw <${tag}>; use @ui-sdk/solid or shared wrappers in controls.tsx.`,
          })
          return
        }
        if (tag !== undefined && FIELD_ELEMENTS.has(tag)) {
          const type = tag === "input" ? literalType(node) : undefined
          if (type === "checkbox") {
            context.report({
              node,
              message: 'Avoid raw <input type="checkbox">; use Switch or Tick from controls.tsx (@ui-sdk/solid).',
            })
            return
          }
          if (type !== "file" && !ownsFields) {
            context.report({
              node,
              message: `Avoid raw <${tag}>; use TextInput, TextArea, Manuscript, SearchField, InlineSearch or SecretInput from controls.tsx (\`bare\` inside a box that is the field).`,
            })
            return
          }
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
