import { defineRule } from "vite-plus/lint/plugins"

export const noRecordStringAny = defineRule({
  create(context) {
    const message = "Give dictionary values a concrete type, or use unknown and narrow them at the boundary."
    return {
      TSTypeReference(node) {
        const args = node.typeArguments?.params
        if (
          node.typeName.type === "Identifier" &&
          node.typeName.name === "Record" &&
          args?.[0]?.type === "TSStringKeyword" &&
          args[1]?.type === "TSAnyKeyword"
        )
          context.report({ node, message })
      },
      TSIndexSignature(node) {
        if (
          node.parameters[0]?.typeAnnotation?.typeAnnotation.type === "TSStringKeyword" &&
          node.typeAnnotation?.typeAnnotation.type === "TSAnyKeyword"
        )
          context.report({ node, message })
      },
    }
  },
})
