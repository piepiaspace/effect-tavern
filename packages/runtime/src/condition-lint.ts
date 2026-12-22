// The lint of an entry's `condition`, the author's plain words for when it is in play (fragment.ts `conditionNotes`):
// words no gate carries out are said, whether the entry is held back until it is wired or sent as if it had none.
import { staticLore, type Card } from "./card.ts"
import { isNever } from "./cond.ts"
import type { Diagnostic } from "./lint.ts"
import { unlocks } from "./paths.ts"

type Gate = "never" | "none" | "wired"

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

const fictionGate = (f: Card["fiction"][number]): Gate => (!f.when ? "none" : isNever(f.when) ? "never" : "wired")

const loreGate = (e: Card["lore"][number]): Gate => {
  const first = unlocks(e)[0]
  return first && isNever(first) ? "never" : staticLore(e) ? "none" : "wired"
}

export const conditionLint = (card: Card): Diagnostic[] => [
  ...card.fiction
    .filter((f) => f.enabled !== false)
    .flatMap((f) => unwired(`fiction.${f.id}.when`, f.condition, fictionGate(f))),
  ...card.lore
    .filter((e) => e.enabled !== false)
    .flatMap((e) => unwired(`lore.${e.id}.unlock`, e.condition, loreGate(e))),
]
