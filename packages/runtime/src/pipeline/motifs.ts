import type { Turn } from "../journal.ts"
import { FLOOR } from "../polish.ts"

/** Strip machine-generated preparation (`motifs`, and optionally `activeKnots`). Returns `turn` unchanged when nothing
 *  needs stripping so callers can skip redundant commits. */
export const stripMachinePreparation = (turn: Turn, options: { readonly stripActiveKnots?: boolean } = {}): Turn => {
  const dropMotifs = turn.motifs !== undefined
  const dropKnots = Boolean(options.stripActiveKnots) && turn.activeKnots !== undefined
  if (!dropMotifs && !dropKnots) return turn
  const { motifs: _motifs, activeKnots: _knots, ...rest } = turn
  return {
    ...rest,
    ...(!dropKnots && turn.activeKnots !== undefined && { activeKnots: turn.activeKnots }),
  }
}

/** Shared echo/motif gate for both sleep-time motif extraction and polish consumption. */
export const echoEnabled = (echo: boolean | undefined): boolean => echo !== false

export const polishEchoEnabled = (echo: boolean | undefined, proseLength: number): boolean =>
  echoEnabled(echo) && proseLength >= FLOOR
