import { EFFORTS as LEVELS, type Effort } from "@effect-tavern/provider/src/effort.ts"
import type { Key } from "./i18n.ts"

const LABELS: Record<Effort, Key> = {
  off: "models.effortOff",
  low: "models.effortLow",
  medium: "models.effortMedium",
  high: "models.effortHigh",
  max: "models.effortMax",
}
/** Every level with what it is called, lowest first. */
export const EFFORTS: readonly (readonly [Effort, Key])[] = LEVELS.map((level) => [level, LABELS[level]])
