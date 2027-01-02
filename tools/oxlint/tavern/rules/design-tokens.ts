// The CSS check in client/test/tokens.test.ts uses the same vocabulary for stylesheets.
import { defineRule } from "vite-plus/lint/plugins"
import { readFileSync } from "node:fs"

const tokens = new Set([
  ...[
    ...readFileSync(new URL("../../../../packages/client/src/tokens.css", import.meta.url), "utf8").matchAll(
      /(--[a-z0-9-]+)\s*:/g,
    ),
  ].map((match) => match[1]),
  "--anchor-width",
  "--available-height",
  "--segmented-control-indicator-top",
  "--segmented-control-indicator-left",
  "--segmented-control-indicator-width",
  "--segmented-control-indicator-height",
])

export const knownDesignToken = defineRule({
  create(context) {
    return {
      Program() {
        const text = context.sourceCode.text
        for (const match of text.matchAll(/var\((--[a-z0-9-]+)/g)) {
          if (!tokens.has(match[1]))
            context.report({
              loc: context.sourceCode.getLocFromIndex(match.index),
              message: `Undefined design token ${match[1]}.`,
            })
        }
      },
    }
  },
})
