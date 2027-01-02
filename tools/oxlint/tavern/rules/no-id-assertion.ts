import { defineRule, type ESTree, type SourceCode } from "vite-plus/lint/plugins"
import { keyName, resolveIdentifier } from "../../anti-slop-effect/shared/effect-modules.ts"

const domainId = /^(?:Story|Node|Card|Pack|Persona|Hat|Provider|Secret|Depot|Entity|Product|Resource|Object|Model)Id$/

function containsId(source: SourceCode, type: ESTree.TSType, seen: Set<ESTree.Node>): boolean {
  if (seen.has(type)) return false
  seen.add(type)
  switch (type.type) {
    case "TSUnionType":
    case "TSIntersectionType":
      return type.types.some((t) => containsId(source, t, seen))
    case "TSParenthesizedType":
      return containsId(source, type.typeAnnotation, seen)
    case "TSArrayType":
      return containsId(source, type.elementType, seen)
    case "TSTypeOperator":
      return type.operator === "readonly" && containsId(source, type.typeAnnotation, seen)
    case "TSTypeReference": {
      const name = type.typeName
      if (name.type === "TSQualifiedName") return domainId.test(name.right.name)
      if (name.type !== "Identifier") return false
      if (domainId.test(name.name)) return true
      if (name.name === "Array" || name.name === "ReadonlyArray")
        return !!type.typeArguments?.params.some((t) => containsId(source, t, seen))
      const def = resolveIdentifier(source, name)?.defs[0]
      if (def?.node.type === "TSTypeAliasDeclaration") return containsId(source, def.node.typeAnnotation, seen)
      if (def?.node.type !== "ImportSpecifier" || def.parent?.type !== "ImportDeclaration") return false
      const imported = keyName(def.node.imported)
      return (
        !!imported &&
        (domainId.test(imported) || (imported === "Id" && /\/(?:log|store)\.ts$/.test(def.parent.source.value)))
      )
    }
    default:
      return false
  }
}

export const noIdAssertion = defineRule({
  create(context) {
    function check(node: ESTree.TSAsExpression | ESTree.TSTypeAssertion) {
      if (containsId(context.sourceCode, node.typeAnnotation, new Set()))
        context.report({ node: node.typeAnnotation, message: "Decode the ID at the boundary or use its constructor." })
    }
    return { TSAsExpression: check, TSTypeAssertion: check }
  },
})
