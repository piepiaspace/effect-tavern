// The lint of an entry's `condition`, the author's plain words for when it is in play (fragment.ts `conditionNotes`):
// words no gate carries out are said, whether the entry is held back until it is wired or sent as if it had none.
import { fictionGate, loreGate, type Card, type Gate } from "./card.ts"
import type { Diagnostic } from "./lint.ts"

const unwired = (path: string, condition: string | undefined, gate: Gate): Diagnostic[] => {
  const words = condition?.trim()
  if (!words || gate === "wired") return []
  return [
    {
      rule: "unwired-condition",
      level: "warn",
      path,
      message:
        gate === "never"
          ? `"${words}" is not wired yet: the entry stays out of play`
          : `"${words}" has no gate: the entry is in play whatever the state`,
      hint: "write the gate the condition describes, with the state it reads",
    },
  ]
}

export const conditionLint = (card: Card): Diagnostic[] => [
  ...card.fiction
    .filter((f) => f.enabled !== false)
    .flatMap((f) => unwired(`fiction.${f.id}.when`, f.condition, fictionGate(f))),
  ...card.lore
    .filter((e) => e.enabled !== false)
    .flatMap((e) => unwired(`lore.${e.id}.unlock`, e.condition, loreGate(e))),
]
