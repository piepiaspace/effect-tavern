// The lint of a view's script: it parses, and it asks `window.tavern` only for what the host has (frontend/dts.ts). A
// member no host has throws as the script runs, and an event none fires is never heard: neither is seen until played.
import { tokenizer, tokTypes } from "acorn"
import type { Card } from "./card.ts"
import { CLIENT_EVENTS, CLIENT_MEMBERS } from "./frontend/dts.ts"
import { transpileViewScript } from "./frontend/transpile.ts"
import type { Diagnostic } from "./lint.ts"

const INLINE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi
const dot = (s: string) => s === "." || s === "?."

const unknown = (script: string, path: string): Diagnostic[] => {
  const members = new Set<string>()
  const events = new Set<string>()
  try {
    const tokens = [...tokenizer(script, { ecmaVersion: "latest" })]
    const at = (i: number) => (tokens[i] ? script.slice(tokens[i].start, tokens[i].end) : "")
    for (const [i, token] of tokens.entries()) {
      if (token.type !== tokTypes.name || at(i) !== "tavern" || !dot(at(i + 1))) continue
      if (dot(at(i - 1)) && (at(i - 2) !== "window" || dot(at(i - 3)))) continue
      const name = at(i + 2)
      if (tokens[i + 2]?.type === tokTypes.name && !CLIENT_MEMBERS.has(name)) members.add(name)
      if (name !== "on" || at(i + 3) !== "(") continue
      const event =
        tokens[i + 4]?.type === tokTypes.string
          ? at(i + 4).slice(1, -1)
          : tokens[i + 5]?.type === tokTypes.template && tokens[i + 6]?.type === tokTypes.backQuote
            ? at(i + 5)
            : undefined
      if (event !== undefined && !CLIENT_EVENTS.has(event)) events.add(event)
    }
  } catch {
    // Syntax diagnostics belong to the script compiler.
    return []
  }
  return [
    ...[...members].map((name) => ({
      rule: "unknown-view-api",
      level: "warn" as const,
      path,
      message: `tavern.${name} does not exist: the script throws where it is called`,
      hint: `tavern has ${[...CLIENT_MEMBERS].join(", ")}`,
    })),
    ...[...events].map((name) => ({
      rule: "unknown-view-api",
      level: "warn" as const,
      path,
      message: `tavern.on("${name}") listens for an event the host never fires`,
      hint: `the events are ${[...CLIENT_EVENTS].join(", ")}`,
    })),
  ]
}

export const viewLint = (card: Card): Diagnostic[] =>
  (card.views ?? []).flatMap((view) => {
    const path = `views.${view.id}`
    const out = [...view.html.matchAll(INLINE)].flatMap(([, attrs, body]) => {
      const type = /\stype\s*=\s*["']?([^\s"';]+)/i.exec(attrs)?.[1]
      return type && !/^(?:module|(?:application|text)\/(?:java|ecma)script)$/i.test(type)
        ? []
        : unknown(body, `${path}.html`)
    })
    if (!view.script) return out
    try {
      out.push(...unknown(transpileViewScript(view.script), `${path}.script`))
    } catch (err) {
      out.push({
        rule: "bad-view",
        level: "error",
        path: `${path}.script`,
        message: `view script syntax error: ${err instanceof Error ? err.message : String(err)}`,
        hint: "fix the JavaScript/TypeScript syntax error",
      })
    }
    return out
  })
