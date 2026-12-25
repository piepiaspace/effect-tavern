// The lint of an entry's `condition`, the author's plain words for when it is in play (fragment.ts `conditionNotes`):
// words no gate carries out are said, whether the entry is held back until it is wired or sent as if it had none, and
// so is a gate no words tell of, which the workshop can only show as wired.
import { fictionGate, loreGate, type Card, type Gate } from "./card.ts"
import type { Diagnostic } from "./lint.ts"

const conditionOf = (entry: string, field: "when" | "unlock", condition: string | undefined, gate: Gate) => {
  const words = condition?.trim()
  const warn = (rule: string, path: string, message: string, hint: string): Diagnostic[] => [
    { rule, level: "warn", path: `${entry}.${path}`, message, hint },
  ]
  if (gate === "wired")
    return words
      ? []
      : warn(
          "missing-condition",
          "condition",
          "the gate is wired, but no plain words say when the entry is in play",
          "write `condition`: one short sentence saying what the gate checks",
        )
  if (words)
    return warn(
      "unwired-condition",
      field,
      gate === "never"
        ? `"${words}" is not wired yet: the entry stays out of play`
        : `"${words}" has no gate: the entry is in play whatever the state`,
      "write the gate the condition describes, with the state it reads",
    )
  return gate === "none"
    ? []
    : warn(
        "unwired-condition",
        field,
        "the entry stays out of play until its gate is wired",
        "describe when it should be in play, or disable it",
      )
}

export const conditionLint = (card: Card): Diagnostic[] => [
  ...card.fiction
    .filter((f) => f.enabled !== false)
    .flatMap((f) => conditionOf(`fiction.${f.id}`, "when", f.condition, fictionGate(f))),
  ...card.lore
    .filter((e) => e.enabled !== false)
    .flatMap((e) => conditionOf(`lore.${e.id}`, "unlock", e.condition, loreGate(e))),
]
