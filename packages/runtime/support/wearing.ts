// The built-in roles with a Hat on, for a session that is about what the Hat sends: the Narrator unless others are named.
import { resolveAgents } from "../src/agents/index.ts"
import { HatId } from "../src/ids.ts"

export const wearing = (hat: string, roles: readonly string[] = ["narrator"]) =>
  resolveAgents(Object.fromEntries(roles.map((role) => [`builtin:${role}`, { hat: HatId.make(hat) }])))
