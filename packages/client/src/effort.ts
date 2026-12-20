import type { Effort } from "@effect-tavern/provider/src/call.ts"
import type { Key } from "./i18n.ts"

export const EFFORTS: readonly [Effort, Key][] = [
  ["off", "models.effortOff"],
  ["low", "models.effortLow"],
  ["medium", "models.effortMedium"],
  ["high", "models.effortHigh"],
  ["max", "models.effortMax"],
]
