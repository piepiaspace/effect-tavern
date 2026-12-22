// The lint of a view's script: it parses, and it asks `window.tavern` only for what the host has (frontend/dts.ts). A
// member no host has throws as the script runs, and an event none fires is never heard: neither is seen until played.
import type { Card } from "./card.ts"
import { CLIENT_EVENTS, CLIENT_MEMBERS } from "./frontend/dts.ts"
import { transpileViewScript } from "./frontend/transpile.ts"
import type { Diagnostic } from "./lint.ts"

const COMMENTS = /\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm
const MEMBER = /(?<![\w$.])(?:window\s*\.\s*)?tavern\s*\??\.\s*([A-Za-z_$][\w$]*)/g
const EVENT = /(?<![\w$.])(?:window\s*\.\s*)?tavern\s*\??\.\s*on\s*\(\s*(["'`])([^"'`$]*)\1/g
const INLINE = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi

const unknown = (script: string, path: string): Diagnostic[] => {
  const code = script.replace(COMMENTS, "")
  const missing = (names: Iterable<string>, has: ReadonlySet<string>) => [...new Set(names)].filter((n) => !has.has(n))
  const members = missing(
    [...code.matchAll(MEMBER)].map((m) => m[1]),
    CLIENT_MEMBERS,
  )
  const events = missing(
    [...code.matchAll(EVENT)].map((m) => m[2]),
    CLIENT_EVENTS,
  )
  return [
    ...members.map((name) => ({
      rule: "unknown-view-api",
      level: "warn" as const,
      path,
      message: `tavern.${name} does not exist: the script throws where it is called`,
      hint: `tavern has ${[...CLIENT_MEMBERS].join(", ")}`,
    })),
    ...events.map((name) => ({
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
    const out = [...view.html.matchAll(INLINE)].flatMap((m) => unknown(m[1], `${path}.html`))
    if (!view.script) return out
    try {
      transpileViewScript(view.script)
    } catch (err) {
      out.push({
        rule: "bad-view",
        level: "error",
        path: `${path}.script`,
        message: `view script syntax error: ${err instanceof Error ? err.message : String(err)}`,
        hint: "fix the JavaScript/TypeScript syntax error",
      })
      return out
    }
    return [...out, ...unknown(view.script, `${path}.script`)]
  })
