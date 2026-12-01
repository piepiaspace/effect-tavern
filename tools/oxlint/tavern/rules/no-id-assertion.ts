import { defineRule } from "@oxlint/plugins"

const domainId = /^(?:Story|Node|Card|Pack|Persona|Hat|Provider|Secret|Depot|Entity|Product|Resource|Object|Model)Id$/

export const noIdAssertion = defineRule({
  create(context) {
    const aliases = new Set<string>()
    return {
      ImportSpecifier(node) {
        const name = node.imported.type === "Identifier" ? node.imported.name : node.imported.value
        if (domainId.test(name)) aliases.add(node.local.name)
      },
      "TSAsExpression > TSTypeReference, TSTypeAssertion > TSTypeReference, TSAsExpression > TSArrayType > TSTypeReference, TSTypeAssertion > TSArrayType > TSTypeReference"(node) {
        const name = node.typeName.type === "Identifier" ? node.typeName.name : node.typeName.right.name
        if (domainId.test(name) || aliases.has(name))
          context.report({ node, message: "Decode the ID at the boundary or use its constructor." })
      },
    }
  },
})
