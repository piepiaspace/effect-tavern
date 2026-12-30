// What a writing pack's theater must hold to beyond what any theater does (theater.ts `checkTheater`).
import { checkTheater, theaterStateReads, type Theater } from "./theater.ts"

/** Why a writing pack cannot hold this theater; none when it can. A pack goes under any card: it has no state to read. */
export const packTheaterProblem = (t: Theater): string | undefined => {
  const reads = theaterStateReads(t)
  if (reads.length)
    return `writing pack theaters have no card state to read, and this one has ${reads.join(" and ")}: it belongs to a card`
  if (t.inputPhase === "postState")
    return 'writing pack theaters have no card state to wait for: inputPhase "postState" belongs to a card'
  try {
    checkTheater(t)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
