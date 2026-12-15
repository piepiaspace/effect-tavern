import type { Turn } from "../journal.ts"
import { FLOOR } from "../polish.ts"

/** Strip machine-generated preparation (`motifs`). Returns `turn` unchanged when nothing needs stripping so callers
 *  can skip redundant commits. */
export const stripMachinePreparation = (turn: Turn): Turn => {
  if (turn.motifs === undefined) return turn
  const { motifs: _, ...rest } = turn
  return rest
}

/** Shared echo/motif gate for both sleep-time motif extraction and polish consumption. */
export const echoEnabled = (echo: boolean | undefined): boolean => echo !== false

export const polishEchoEnabled = (echo: boolean | undefined, proseLength: number): boolean =>
  echoEnabled(echo) && proseLength >= FLOOR
