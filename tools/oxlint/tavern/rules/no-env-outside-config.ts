// CLI flags and environment variables in packages/server/src/ are read in cli/config.ts (plus explicit platform
// boundaries listed in `allow`), never scattered across server modules.
import { defineRule } from "vite-plus/lint/plugins"
import type { ESTree } from "vite-plus/lint/plugins"

export const noEnvOutsideConfig = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Read environment variables only in packages/server/src/cli/config.ts (or allowed boundaries).",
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
    const allow = (context.options[0] as { allow?: string[] } | undefined)?.allow ?? []
    const file = context.filename.replaceAll("\\", "/")
    if (allow.some((suffix) => file.endsWith(`/${suffix}`))) return {}
    return {
      MemberExpression(node: ESTree.MemberExpression) {
        if (
          !node.computed &&
          node.object.type === "Identifier" &&
          (node.object.name === "process" || node.object.name === "Bun") &&
          node.property.type === "Identifier" &&
          node.property.name === "env"
        ) {
          context.report({
            node,
            message: `Read ${node.object.name}.env in packages/server/src/cli/config.ts and pass config down.`,
          })
        }
      },
    }
  },
})
