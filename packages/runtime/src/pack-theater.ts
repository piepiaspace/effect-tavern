// What a writing pack's theater must hold to beyond what any theater does (theater.ts `checkTheater`).
import { BUILTIN_AGENTS } from "./agents/builtin.ts"
import { checkTheater, theaterStateReads, type Theater } from "./theater.ts"

const WRITERS = BUILTIN_AGENTS.flatMap((a) => (a.works.product ? [a.id] : []))

/** Why a writing pack cannot hold this theater; none when it can. A pack goes under any card: it has no state to read,
 *  and the only roles it can count on are the tavern's own. */
export const packTheaterProblem = (t: Theater): string | undefined => {
  const reads = theaterStateReads(t)
  if (reads.length)
    return `writing pack theaters have no card state to read, and this one has ${reads.join(" and ")}: it belongs to a card`
  if (t.inputPhase === "postState")
    return 'writing pack theaters have no card state to wait for: inputPhase "postState" belongs to a card'
  if (t.agentRef !== undefined && !WRITERS.includes(t.agentRef))
    return `no product work on agent ${t.agentRef}: a writing pack's theater names one of ${WRITERS.join(" or ")}`
  try {
    checkTheater(t)
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}
