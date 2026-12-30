// The lint of a theater's own declaration: its schema is valid, a judge gates only an automatic one, one that reads the
// state is written after record has settled it, and one composer theater at most contends for the input box.
import type { Card } from "./card.ts"
import type { Diagnostic } from "./lint.ts"
import { compileTheaterSchema, composersFor, inputPhaseProblem, viewedTheaters } from "./theater.ts"

const declarations = (card: Card): Diagnostic[] =>
  (card.theaters ?? []).flatMap((t) => {
    const out: Diagnostic[] = []
    const bad = (message: string) =>
      out.push({ rule: "bad-theater", level: "error", path: `theaters.${t.id}`, message })
    if (t.judge !== undefined && t.trigger === "demand") bad("judge applies only to automatic theaters")
    const phase = inputPhaseProblem(t)
    if (phase) bad(phase)
    try {
      compileTheaterSchema(t)
    } catch (cause) {
      bad(`schema: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    return out
  })

const composers = (card: Card): Diagnostic[] => {
  const [slot, ...idle] = composersFor(card.theaters ?? [], viewedTheaters(card.views))
  return idle.map((t) => ({
    rule: "composer-slot",
    level: "warn",
    path: `theaters.${t.id}`,
    message: `${slot.id} already holds the place above the input box: ${t.id} is never written`,
    hint: "keep one composer theater on, or have a view consume the other",
  }))
}

export const theaterLint = (card: Card): Diagnostic[] => [...declarations(card), ...composers(card)]
