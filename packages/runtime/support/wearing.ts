// A built-in role's settings with the same ones on many of its works, for a session that is about what they do rather
// than about which work has them. A work takes nothing from another: what a test wants on two of them it says twice.
import { BUILTIN_AGENTS } from "../src/agents/builtin.ts"
import { editWorks, resolveAgents, type AgentDelta, type WorkDelta } from "../src/agents/index.ts"
import { HatId } from "../src/ids.ts"

/** `own` on each of the works named (all a language model does, when none is). */
export const onWorks = (role: string, own: WorkDelta, works?: readonly string[]): AgentDelta =>
  editWorks({ definition: BUILTIN_AGENTS.find((a) => a.id === role)!, delta: {} }, () => own, works)

/** The built-in roles with a Hat on every work: the Narrator unless others are named. */
export const wearing = (hat: string, roles: readonly string[] = ["narrator"]) =>
  resolveAgents(
    Object.fromEntries(roles.map((role) => [`builtin:${role}`, onWorks(`builtin:${role}`, { hat: HatId.make(hat) })])),
  )
